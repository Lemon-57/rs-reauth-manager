"""Isolated reauth-web login adapter. RS owns PKCE, token exchange and persistence."""
from __future__ import annotations

import base64
import contextlib
import json
import logging
import os
import random
import re
import sys
import threading
import time
from urllib.parse import parse_qs, urlencode, urlsplit, urlunsplit
from diagnostics import describe_failure, mfa_generation_failure, mfa_shape, mfa_page, response_mfa_error, retry_action, stage_for_url, transport_reason
from mailcom import MailcomClient, MicrosoftRtClient, mailbox_password, msrt_credentials
from mailshop_rt import MailshopError, fetch_rt
from tracing import ObservedSession
from workspace_pages import workspace_page


def emit(event, **fields):
    sys.__stdout__.write(json.dumps({"event": event, **fields}) + "\n")
    sys.__stdout__.flush()


def parse_notes(notes, email):
    if not isinstance(notes, str) or len(notes) > 2000 or any(c in notes for c in "\r\n\0"):
        raise ValueError("credentials")
    parts = notes.strip().split("----")
    if len(parts) not in (3, 4, 5) or parts[0].strip().casefold() != email.strip().casefold() or not all(parts[1:]):
        raise ValueError("credentials")
    secret = parts[-1].strip().upper().replace(" ", "")
    core = secret.rstrip('=')
    if len(core) < 16 or not base64.b32decode(secret + "=" * (-len(secret) % 8), casefold=True):
        raise ValueError("credentials")
    return parts[0].strip(), parts[1], secret


def mailcom_client(data, email):
    key = data.get('mailcomKey')
    msrt = msrt_credentials(data.get('notes'), email)
    if msrt:
        client_id, refresh_token = msrt
        try:
            return MicrosoftRtClient(email, client_id, refresh_token, api_key=key)
        except (TypeError, ValueError):
            return None
    password = mailbox_password(data.get('notes'), email)
    if not password or not isinstance(key, str) or not key:
        return None
    try:
        return MailcomClient(email, password, key)
    except (TypeError, ValueError):
        return None


def authorization(url):
    def parse(value):
        if not isinstance(value, str) or not value or len(value) > 16384 or any(ord(c) <= 32 or ord(c) == 127 for c in value):
            raise ValueError("authorization")
        parsed = urlsplit(value)
        params = parse_qs(parsed.query, keep_blank_values=True, max_num_fields=64)
        if parsed.fragment or any(len(values) != 1 for values in params.values()):
            raise ValueError("authorization")
        return parsed, params

    try:
        parsed, params = parse(url)
        # RS wraps the upstream authorize URL in the official desktop entry point.
        if parsed.scheme == "https" and parsed.netloc == "chatgpt.com" and parsed.path == "/codex/desktop-auth":
            url = params.get("authorize_url", [""])[0]
            parsed, params = parse(url)
        if parsed.scheme != "https" or parsed.netloc != "auth.openai.com" or parsed.path != "/oauth/authorize":
            raise ValueError("authorization")
        required = ["state", "redirect_uri", "code_challenge", "client_id", "response_type", "code_challenge_method"]
        if any(not params.get(k, [""])[0] for k in required):
            raise ValueError("authorization")
        if params["response_type"] != ["code"] or params["code_challenge_method"] != ["S256"] or not re.fullmatch(r"[A-Za-z0-9_-]{43}", params["code_challenge"][0]):
            raise ValueError("authorization")
        if any(ord(c) <= 32 or ord(c) == 127 for k in required for c in params[k][0]):
            raise ValueError("authorization")
        redirect = urlsplit(params["redirect_uri"][0])
        if redirect.scheme != "http" or redirect.netloc not in {"localhost:1455", "127.0.0.1:1455"} or redirect.path != "/auth/callback" or redirect.query or redirect.fragment:
            raise ValueError("authorization")
        return url, params["state"][0], redirect
    except (ValueError, TypeError):
        raise ValueError("authorization") from None


def error_code(result):
    return describe_failure(result)['code']


def workspace_ids_from_text(text, original):
    return [w['id'] for w in workspace_page(text)['workspaces'] if w['id'] != original]


def run(data):
    used_codes = set()
    previous = None
    for attempt in range(2):
        failure = _run_once(data, used_codes)
        if failure is None:
            return
        if attempt == 0 and retry_action(failure) == 'restart_login':
            previous = failure['diagnostic']
            emit('step', step='session_restart')
            continue
        if previous is not None:
            diagnostic = failure.setdefault('diagnostic', describe_failure({'error': failure.get('code')})['diagnostic'])
            if failure.get('code') == 'workspace':
                diagnostic['stage'] = 'workspace'
            diagnostic['sessionRestarts'] = 1
            diagnostic['previousLogin'] = previous
        emit('error', **failure)
        return


def _run_once(data, used_codes):
    email, password, secret = parse_notes(data["notes"], data["email"])
    authorize_url, state, redirect = authorization(data["authorizationUrl"])
    proxy = str(data["proxy"])
    parsed_proxy = urlsplit(proxy)
    if parsed_proxy.scheme not in {"http", "https", "socks5", "socks5h"} or not parsed_proxy.hostname:
        raise ValueError("proxy")
    from vendor.lib.chatgpt_client import ChatGPTClient
    from vendor.lib.oauth_client import OAuthClient
    from totp import TotpMfaClient
    from fallback import WorkspaceUnavailable, WorkspaceUpgrade, automatic_free_candidate, free_workspace_candidate, new_account_workspace_candidate, merge_workspace_evidence, recover_free, recover_team, recover_unbound_free, team_candidate, workspace_choices

    target = str(data.get("accountId") or "")
    forced = data.get("forceWorkspaceId")
    forced_free = data.get("forceFree") is True
    recover_workspace = data.get('recoverWorkspace') is True
    if recover_workspace and (target or not data.get('userId') or str(data.get('planType') or '').lower() != 'free' or forced or forced_free or data.get('newAccount')):
        raise ValueError('workspace')
    new_account = data.get("newAccount") is True or recover_workspace
    allow_free_new = recover_workspace or (new_account and data.get("allowFreeNew") is True)
    accept_current_profile = data.get('acceptCurrentProfile') is True and bool(target and data.get('userId')) and not (new_account or forced or forced_free)
    auto_team = str(data.get('planType') or '').strip().lower() == 'free' and not forced and not forced_free
    if forced is not None and (not isinstance(forced, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", forced) or forced == target):
        raise ValueError("workspace")

    class BoundOAuthClient(OAuthClient):
        bound_workspace = False
        workspace_selection_attempted = False
        selected_workspace = forced or ("" if new_account else target)
        selected_plan = None
        followed_current_workspace = False
        workspace_candidates = []
        unbound_workspace = False
        last_attempt = None
        failed_authorization = None
        last_mfa_verification = None
        local_mfa_failure = None
        session_evidence = None
        session_lookup_failure = None
        unresolved_workspace = None
        phone_resume_attempted = False

        def _phone_required(self):
            self.last_attempt = {'stage': 'phone', 'httpStatus': None}
            self.failed_authorization = describe_failure({'error': 'phone_required'}, attempt=self.last_attempt)
            self.last_oauth_error = 'phone_required'

        def _oauth_drive_external_login_for_continue(self, **kwargs):
            if self.phone_resume_attempted:
                self._phone_required()
                return ''
            return super()._oauth_drive_external_login_for_continue(**kwargs)

        def _oauth_complete_totp_mfa_for_continue(self, **kwargs):
            if self.phone_resume_attempted:
                self._phone_required()
                return ''
            return super()._oauth_complete_totp_mfa_for_continue(**kwargs)

        def _oauth_complete_add_phone_for_continue(self, email, device_id, user_agent, impersonate, sms_client, current_url):
            # Resume exactly the RS-owned URL with the authenticated session.
            # The upstream still decides whether phone verification is mandatory.
            if not self.phone_resume_attempted:
                self.phone_resume_attempted = True
                emit('step', step='phone_resume')
                return authorize_url
            self._phone_required()
            raise ValueError('phone_required')

        def _oauth_request(self, method, url, **kwargs):
            self.last_attempt = {'stage': stage_for_url(url), 'httpStatus': None}
            if method.upper() == 'POST' and self.last_attempt['stage'] in {'workspace', 'organization'}:
                self.workspace_selection_attempted = True
            if self.last_attempt['stage'] == 'mfa_verify':
                code = kwargs.get('json', {}).get('code')
                if isinstance(code, str) and re.fullmatch(r'\d{6}', code):
                    used_codes.add(code)
            if self.last_attempt['stage'] == 'mfa_issue':
                self.last_mfa_verification = None
            try:
                response = super()._oauth_request(method, url, **kwargs)
            except Exception as exc:
                self.last_attempt['transport'] = transport_reason(exc)
                raise
            self.last_attempt['httpStatus'] = getattr(response, 'status_code', None)
            if self.last_attempt['stage'] in {'mfa_verify', 'mfa_issue'}:
                self.last_attempt['mfaError'] = response_mfa_error(response)
            if self.last_attempt['stage'] == 'mfa_verify':
                if self.last_attempt['httpStatus'] == 200:
                    self.last_attempt['mfaShape'] = mfa_shape(response)
                    self.last_attempt['mfaPage'] = mfa_page(response)
                self.last_mfa_verification = describe_failure(attempt=self.last_attempt)
            if self.last_attempt['stage'] in {'workspace', 'organization'}:
                status = self.last_attempt['httpStatus']
                if status not in {200, 201, 204, 301, 302, 303, 307, 308} or self.last_attempt.get('hasError') or (status in {200, 201} and self.last_attempt.get('responseState')):
                    self.failed_authorization = describe_failure({'error': 'workspace_selection_failed'}, attempt=self.last_attempt)
                    raise ValueError('workspace_selection_failed')
                if self.last_attempt['stage'] == 'workspace' and kwargs.get('json', {}).get('workspace_id') == self.selected_workspace:
                    self.bound_workspace = True
            return response

        def _exchange_code_for_tokens(self, *args, **kwargs):
            # All authorization codes belong to RS, including workspace recovery.
            raise ValueError('native_exchange_required')

        def _remember_workspace(self, value):
            value = str(value or '').strip()
            if re.fullmatch(r'[A-Za-z0-9_-]{1,128}', value) and value != target and value not in self.workspace_candidates:
                self.workspace_candidates.append(value)
            return value

        def _extract_workspace_id_from_session(self):
            selected = self.selected_workspace
            session = self._decode_oauth_session_cookie()
            self.session_evidence = session
            self.session_lookup_failure = None
            if session is None and self.last_attempt and self.last_attempt.get('stage') == 'session_lookup' and (self.last_attempt.get('transport') or self.last_attempt.get('responseState') or (self.last_attempt.get('httpStatus') or 0) >= 400):
                self.session_lookup_failure = describe_failure(attempt=self.last_attempt)
            for choice in workspace_choices(session, target):
                self._remember_workspace(choice['id'])
            if new_account and not selected:
                candidate = team_candidate(session, "")
                self.selected_plan = 'team' if candidate else 'free'
                if not candidate and allow_free_new:
                    try:
                        candidate = (free_workspace_candidate if recover_workspace else new_account_workspace_candidate)(session, "")
                    except ValueError as exc:
                        if str(exc) != "free_workspace_missing":
                            raise
                if candidate:
                    self.selected_workspace = candidate
                    return candidate
                return ""
            if auto_team and selected == target and not getattr(self, 'selecting_team', False):
                return ''
            if not selected:
                if self.unbound_workspace:
                    try:
                        selected = free_workspace_candidate(session, target, allow_original=forced_free and str(data.get('planType') or '').strip().lower() == 'free')
                    except ValueError as exc:
                        if str(exc) == 'free_workspace_missing':
                            return ''
                        raise
                    self.selected_workspace = selected
                    return selected
                raise ValueError("workspace")
            session = session if isinstance(session, dict) else {}
            workspaces = session.get("workspaces")
            workspaces = workspaces if isinstance(workspaces, list) else []
            if session.get("workspace_id") == selected or any(isinstance(w, dict) and w.get("id") == selected for w in workspaces):
                return selected
            return ""

        def _extract_workspace_id_from_html(self, html_text):
            evidence = workspace_page(html_text)
            for choice in workspace_choices(evidence, target):
                self._remember_workspace(choice['id'])
            ids = {workspace['id'] for workspace in evidence['workspaces']}
            if new_account and not self.selected_workspace:
                candidate = team_candidate(evidence, "")
                self.selected_plan = 'team' if candidate else 'free'
                if not candidate and allow_free_new:
                    try:
                        candidate = (free_workspace_candidate if recover_workspace else new_account_workspace_candidate)(evidence, "")
                    except ValueError as exc:
                        if str(exc) != "free_workspace_missing":
                            raise
                if candidate:
                    self.selected_workspace = candidate
                    return candidate
                return ""
            session = self.session_evidence if isinstance(self.session_evidence, dict) else {}
            original_selected = self.selected_workspace == target
            prefer_team = auto_team and original_selected and not getattr(self, 'selecting_team', False)
            if not prefer_team and self.selected_workspace and self.selected_workspace in ids:
                return self._remember_workspace(self.selected_workspace)
            combined = merge_workspace_evidence(session, evidence) if original_selected and (auto_team or accept_current_profile) else {'workspaces': []}
            listed = {workspace['id'] for workspace in combined['workspaces']}
            current = session.get('workspace_id')
            manual_current = (accept_current_profile and original_selected and not data.get('automatic')
                              and isinstance(current, str) and current in listed and target not in listed
                              and (not ids or current in ids))
            if prefer_team:
                try:
                    team = team_candidate(combined, target, allow_original=True)
                except ValueError as failure:
                    if str(failure) != 'workspace' or not manual_current:
                        raise
                    team = None
                if team:
                    raise WorkspaceUpgrade(team)
                if target in listed or current == target:
                    return target
            if accept_current_profile and original_selected:
                candidates = listed | {choice['id'] for choice in workspace_choices(session, target)}
                if target not in candidates:
                    candidate = current if manual_current else None
                    if candidate is None and len(candidates) == 1:
                        candidate = next(iter(candidates))
                    if candidate and (not ids or candidate in ids):
                        self.selected_workspace = candidate
                        self.followed_current_workspace = manual_current
                        return candidate
            if not ids:
                personal = None
                if self.selected_workspace == target and not accept_current_profile:
                    try:
                        personal = automatic_free_candidate(self.session_evidence, target)
                    except ValueError:
                        pass
                failure = self.session_lookup_failure
                if failure is None:
                    failure = describe_failure({'error': 'free_workspace_missing'}) if self.unbound_workspace else {'code': 'workspace', 'workspaces': []}
                self.unresolved_workspace = {'attempt': self.last_attempt, 'failure': failure, 'personal': personal}
                # 让原库继续处理 continue_url / 嵌入跳转，不能把中间页当作最终失败。
                return ''
            if self.unbound_workspace:
                try:
                    selected = free_workspace_candidate(evidence, target, allow_original=forced_free and str(data.get('planType') or '').strip().lower() == 'free')
                except ValueError as exc:
                    if str(exc) == 'free_workspace_missing' and not ids and self.session_lookup_failure:
                        self.failed_authorization = self.session_lookup_failure
                    raise
                self.selected_workspace = selected
                return selected
            if self.selected_workspace == target and not accept_current_profile:
                for source in [evidence, self.session_evidence]:
                    try:
                        personal = automatic_free_candidate(source, target)
                    except ValueError:
                        continue
                    if personal in ids:
                        raise WorkspaceUnavailable(personal)
            if not ids and self.session_lookup_failure:
                self.failed_authorization = self.session_lookup_failure
            raise ValueError("workspace")

        def workspace_matches(self):
            if self.bound_workspace:
                return bool(self.selected_workspace)
            session = self._decode_oauth_session_cookie() or {}
            self.session_evidence = session
            workspaces = session.get('workspaces')
            ids = [w.get("id") for w in workspaces if isinstance(w, dict)] if isinstance(workspaces, list) else []
            selected = self.selected_workspace
            return bool(selected) and (self.bound_workspace or session.get("workspace_id") == selected or ids == [selected])

    class ProgressMfa(TotpMfaClient):
        def get_mfa_code(self, timeout=90, exclude_codes=None):
            previous = oauth.last_mfa_verification
            if previous and retry_action(previous) != 'new_code':
                # 只对明确的验证码拒绝换码；其他失败交给外层有界会话恢复。
                oauth.failed_authorization = previous
                return None
            emit("step", step="mfa")
            oauth.local_mfa_failure = None
            exclude_codes = set(exclude_codes or ()) | used_codes
            if exclude_codes:
                timeout = self.period + 5
            try:
                code = super().get_mfa_code(timeout=timeout, exclude_codes=exclude_codes)
            except Exception:
                oauth.local_mfa_failure = mfa_generation_failure('mfa_generation_failed', oauth.last_mfa_verification)
                raise
            if code is None:
                reason = 'mfa_new_code_timeout' if exclude_codes else 'mfa_code_unavailable'
                oauth.local_mfa_failure = mfa_generation_failure(reason, oauth.last_mfa_verification)
            elif not isinstance(code, str) or not re.fullmatch(r'\d{6}', code):
                oauth.local_mfa_failure = mfa_generation_failure('mfa_code_invalid_format', oauth.last_mfa_verification)
            return code

    emit("step", step="session")
    chat = None
    mail_client = mailcom_client(data, email)
    try:
        impersonates = "chrome124,chrome133a,chrome136,chrome120"
        chat = ChatGPTClient(proxy=proxy, verbose=False, impersonate=random.choice(impersonates.split(",")))
        chat.current_email = email
        oauth = BoundOAuthClient({"oauth_phone_strategy": "sms", "sub2api_oauth_max_hops": 20, "oauth_email_otp_max_attempts": 3, "oauth_email_otp_timeout": 150, "sub2api_oauth_impersonates": impersonates, "sub2api_redirect_uri": urlunsplit(redirect)}, proxy=proxy, verbose=False)
        oauth.session.close()
    except Exception as exc:
        if chat is not None:
            try:
                chat.session.close()
            except Exception:
                pass
        return describe_failure(attempt={'stage': 'session', 'httpStatus': None}, exception=exc)
    chat.session = ObservedSession(chat.session, lambda attempt: setattr(oauth, 'last_attempt', attempt))
    oauth.session = chat.session
    def completed(event, result=None, **fields):
        if result is not None:
            if result.get('state') != state or not result.get('code'):
                raise ValueError('state')
            fields['callbackUrl'] = urlunsplit((redirect.scheme, redirect.netloc, redirect.path, urlencode({'state': state, 'code': result['code']}), ''))
        emit(event, deviceId=chat.device_id, **fields)
    try:
        emit("step", step="login")
        def authorize(url, expected):
            oauth.last_attempt = {'stage': 'authorize', 'httpStatus': None}
            oauth.failed_authorization = None
            oauth.last_mfa_verification = None
            oauth.local_mfa_failure = None
            oauth.bound_workspace = False
            oauth.followed_current_workspace = False
            oauth.workspace_selection_attempted = False
            oauth.workspace_candidates = []
            oauth.session_evidence = None
            oauth.session_lookup_failure = None
            oauth.unresolved_workspace = None
            result = oauth.authorize_external_oauth_url(url, chat, expected_state=expected, user_agent=chat.ua, impersonate=chat.impersonate, email=email, password=password, mail_client=mail_client, mfa_client=ProgressMfa(secret))
            if not isinstance(result, dict) or result.get('ok') is not True:
                pending = oauth.unresolved_workspace
                if isinstance(result, dict) and result.get('error') in {'oauth_callback_not_found', 'oauth_callback_timeout'} and pending and pending['attempt'] is oauth.last_attempt:
                    if pending['personal']:
                        raise WorkspaceUnavailable(pending['personal'])
                    if pending['failure']['code'] == 'workspace':
                        raise ValueError('workspace')
                    oauth.failed_authorization = pending['failure']
                if mail_client is not None and mail_client.last_error is not None:
                    oauth.failed_authorization = {
                        'code': 'human',
                        'diagnostic': {
                            'stage': 'email_verify',
                            'reason': 'mailcom_' + mail_client.last_error.reason,
                            **{name: value for name, value in mail_client.last_error.diagnostic().items() if name != 'reason'},
                        },
                    }
                oauth.failed_authorization = oauth.failed_authorization or oauth.local_mfa_failure or describe_failure(result, attempt=oauth.last_attempt)
            return result

        def fallback(personal):
            if not data.get("userId"):
                raise ValueError("fallback_identity")
            oauth.bound_workspace = False
            result = recover_free(oauth, chat, authorize_url, data, personal, authorize)
            completed("free_fallback", workspaceId=personal, originalWorkspaceId=target, originalWorkspaceUnavailable=True, result=result)

        try:
            if forced_free:
                result, workspace = recover_unbound_free(oauth, chat, authorize_url, data, authorize)
                completed("forced_free", workspaceId=workspace, originalWorkspaceId=target, administratorConfirmed=True, result=result)
                return
            if forced:
                result = recover_free(oauth, chat, authorize_url, data, forced, authorize, force=True)
                completed("forced_workspace", workspaceId=forced, originalWorkspaceId=target, administratorConfirmed=True, result=result)
                return
            try:
                result = authorize(authorize_url, state)
            except WorkspaceUpgrade as upgrade:
                result = recover_team(oauth, chat, authorize_url, data, upgrade.workspace_id, authorize)
                completed('team_upgrade', workspaceId=upgrade.workspace_id, originalWorkspaceId=target, uniqueTeamConfirmed=True, result=result)
                return
            except WorkspaceUnavailable as unavailable:
                fallback(unavailable.personal_id)
                return
            if new_account:
                require_workspace_binding = recover_workspace or oauth.workspace_selection_attempted or oauth.bound_workspace
                if isinstance(result, dict) and result.get('ok') is True and result.get('state') != state:
                    raise ValueError('state')
                if (
                    not isinstance(result, dict)
                    or result.get("ok") is not True
                    or not isinstance(result.get("code"), str)
                    or not result["code"]
                    or (require_workspace_binding and not oauth.workspace_matches())
                ):
                    raise ValueError("workspace")
                fields = {'selectedPlan': oauth.selected_plan, 'uniqueWorkspaceConfirmed': True} if recover_workspace else {}
                if require_workspace_binding:
                    fields['workspaceId'] = oauth.selected_workspace
                completed("workspace_recovered" if recover_workspace else "complete", result=result, **fields)
                return
            if not isinstance(result, dict) or not result.get("ok"):
                return oauth.failed_authorization
            if result.get("state") != state or not result.get("code"):
                raise ValueError("state")
            if auto_team and not (oauth.followed_current_workspace and oauth.bound_workspace):
                session = oauth._decode_oauth_session_cookie()
                oauth.session_evidence = session
                for choice in workspace_choices(session, target):
                    oauth._remember_workspace(choice['id'])
                team = team_candidate(session, target, allow_original=True)
                if team:
                    result = recover_team(oauth, chat, authorize_url, data, team, authorize)
                    completed('team_upgrade', workspaceId=team, originalWorkspaceId=target, uniqueTeamConfirmed=True, result=result)
                    return
            if accept_current_profile:
                workspace = oauth.selected_workspace
                fields = {'workspaceId': workspace} if workspace != target and oauth.workspace_matches() else {}
                completed('complete', result=result, **fields)
                return
            if not oauth.workspace_matches():
                fallback(automatic_free_candidate(oauth._decode_oauth_session_cookie(), target))
                return
            callback = urlunsplit((redirect.scheme, redirect.netloc, redirect.path, urlencode({"state": state, "code": result["code"]}), ""))
            completed("complete", callbackUrl=callback)
        except ValueError as exc:
            if oauth.local_mfa_failure is not None:
                return oauth.local_mfa_failure
            if oauth.failed_authorization is not None:
                return oauth.failed_authorization
            if str(exc) != "workspace":
                return describe_failure({'error': str(exc)}, attempt=oauth.last_attempt, exception=None if str(exc) in {'state', 'fallback_identity', 'free_workspace_missing', 'free_workspace_ambiguous', 'workspace_evidence_invalid'} else exc)
            choices = workspace_choices(oauth.session_evidence, target)
            known = {item["id"] for item in choices}
            for value in getattr(oauth, "workspace_candidates", []):
                if value not in known:
                    choices.append({"id": value})
                    known.add(value)
            if len(choices) > 30:
                choices = []
            return {'code': 'workspace', 'workspaces': choices}
        except Exception as exc:
            return oauth.local_mfa_failure or describe_failure(attempt=oauth.last_attempt, exception=exc)
    finally:
        chat.session.close()


def run_mailshop(data):
    try:
        email, password, secret = parse_notes(data['notes'], data['email'])
        api_key = data.get('mailshopRtApiKey')
        if email.rpartition('@')[2].casefold() != 'gmx.com' or not isinstance(api_key, str) or not re.fullmatch(r'[A-Za-z0-9_-]{8,256}', api_key):
            raise ValueError('mailshop_input')
    except (ValueError, KeyError, TypeError, AttributeError):
        emit('error', code='mailshop_rt_unconfirmed', diagnostic={'reason': 'invalid_input'})
        return
    emit('step', step='mailshop_rt')
    try:
        token = fetch_rt(email, password, secret, api_key)
    except MailshopError as error:
        emit('error', code='mailshop_rt_unconfirmed', diagnostic=error.diagnostic)
    else:
        emit('mailshop_rt', refreshToken=token)


def run_sessions(data):
    from sessions import SessionCleanupError, cleanup
    try:
        cleanup(data, emit)
    except SessionCleanupError as error:
        emit('error', code=error.reason)
    except Exception:
        emit('error', code='sessions_transport_unconfirmed')


def main():
    logging.disable(logging.CRITICAL)
    parent = os.getppid()
    def watchdog():
        deadline = time.monotonic() + 420
        while time.monotonic() < deadline and os.getppid() == parent:
            time.sleep(1)
        os._exit(0)
    threading.Thread(target=watchdog, daemon=True).start()
    try:
        raw = sys.stdin.read(131073)
        if len(raw) > 131072:
            raise ValueError('protocol')
        data = json.loads(raw)
        # Vendored diagnostics must never share the structured protocol pipe.
        with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
            if data.get('action') == 'mailshop_rt':
                run_mailshop(data)
                return
            if data.get('action') in {'cleanup_sessions', 'verify_sessions'}:
                run_sessions(data)
                return
            if data.get('action') is not None:
                raise ValueError('protocol')
            run(data)
    except ValueError as exc:
        code = str(exc)
        if code in {'credentials', 'authorization', 'workspace', 'proxy'}:
            emit('error', code=code)
        else:
            emit('error', **describe_failure({'error': code}))
    except Exception:
        emit("error", code="protocol")


if __name__ == "__main__":
    main()
