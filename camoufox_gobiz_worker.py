import argparse
import base64
import json
import os
import re
import sys
import time
import uuid
from typing import Optional
from camoufox.sync_api import Camoufox

DEFAULT_STATE_FILE = ".kaigobiz-worker-state.json"
DEFAULT_COMMAND_FILE = ".kaigobiz-worker-command.json"
COOKIE_DOMAIN_FILTERS = ("gofoodmerchant.co.id", "gobiz.co.id", "gojekapi.com")


def log(msg: str) -> None:
    print(f"[gobiz-worker] {msg}", flush=True)


def format_id_phone(phone: str) -> str:
    digits = re.sub(r"\D", "", phone.strip())
    digits = re.sub(r"^(?:62|0)+", "", digits)
    return f"0{digits}" if digits else ""


def format_id_phone_body(phone: str) -> str:
    digits = re.sub(r"\D", "", phone.strip())
    return re.sub(r"^(?:62|0)+", "", digits)


def parse_jwt_expiry(token: str) -> tuple[Optional[int], Optional[int]]:
    if not token or not isinstance(token, str):
        return None, None
    parts = token.split(".")
    if len(parts) != 3 or not parts[1]:
        return None, None
    try:
        segment = parts[1] + "=" * ((4 - len(parts[1]) % 4) % 4)
        payload = json.loads(base64.urlsafe_b64decode(segment.encode("utf-8")).decode("utf-8"))
        if not isinstance(payload, dict):
            return None, None
        exp = int(payload["exp"]) if isinstance(payload.get("exp"), (int, float)) else None
        iat = int(payload["iat"]) if isinstance(payload.get("iat"), (int, float)) else None
        return exp, iat
    except Exception:
        return None, None


def compute_expiry_fields(access_token: str, expires_in: Optional[int]) -> tuple[str, int]:
    now = time.time()
    exp, iat = parse_jwt_expiry(access_token)
    if exp is not None and exp > now - 60:
        ttl = (exp - iat) if (iat is not None and exp > iat) else max(60, int(exp - now))
        return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(exp)), max(60, int(ttl))

    if isinstance(expires_in, (int, float)) and expires_in > 0:
        ttl = max(60, int(expires_in))
        return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now + ttl)), ttl

    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now + 86400)), 86400


def is_jwt_expired(token: str) -> bool:
    exp, _ = parse_jwt_expiry(token)
    if exp is None:
        return False
    return exp <= time.time()


def build_cookie_header(cookies: list, access_token: str, refresh_token: str) -> tuple[str, dict]:
    cookie_map = {}
    for c in cookies or []:
        domain = str(c.get("domain", "")).lower()
        name = c.get("name")
        value = c.get("value")
        if not name or value is None:
            continue
        if any(f in domain for f in COOKIE_DOMAIN_FILTERS) or not domain:
            cookie_map[name] = str(value)

    if access_token:
        cookie_map["access_token"] = access_token
    if refresh_token:
        cookie_map["refresh_token"] = refresh_token
    if "auth_method" not in cookie_map:
        cookie_map["auth_method"] = "goid"

    header = "; ".join(f"{k}={v}" for k, v in cookie_map.items())
    return header, cookie_map


def extract_browser_session(context, page, intercepted: dict, fallback_identifier: str) -> Optional[dict]:
    cookies = context.cookies()
    token_map = {c.get("name"): c.get("value") for c in cookies if c.get("name")}

    current_acc = intercepted.get("access_token") or token_map.get("access_token")
    current_ref = intercepted.get("refresh_token") or token_map.get("refresh_token") or ""
    expires_in = intercepted.get("expires_in")

    ls_browser_id = None
    try:
        local_storage = page.evaluate("() => ({ ...localStorage })")
        if isinstance(local_storage, dict):
            if not current_acc and local_storage.get("access_token"):
                current_acc = local_storage.get("access_token")
            if not current_ref and local_storage.get("refresh_token"):
                current_ref = local_storage.get("refresh_token")
            ls_browser_id = local_storage.get("browser_id")
            for k, v in local_storage.items():
                if not current_acc or not current_ref:
                    if "token" in k.lower() or "auth" in k.lower():
                        try:
                            parsed = json.loads(v)
                            if isinstance(parsed, dict):
                                if not current_acc and parsed.get("access_token"):
                                    current_acc = parsed.get("access_token")
                                if not current_ref and parsed.get("refresh_token"):
                                    current_ref = parsed.get("refresh_token")
                        except Exception:
                            pass
    except Exception:
        pass

    if not current_acc or is_jwt_expired(current_acc):
        return None

    cookie_header, cookie_map = build_cookie_header(cookies, current_acc, current_ref)
    raw_device_id = cookie_map.get("browser_id") or ls_browser_id or ""
    if raw_device_id and re.match(r"^[0-9a-fA-F-]{16,}$", str(raw_device_id)):
        device_id = str(raw_device_id)
    else:
        device_id = str(uuid.uuid4())

    ua = None
    try:
        ua = page.evaluate("() => navigator.userAgent")
    except Exception:
        ua = None

    expires_at, ttl_seconds = compute_expiry_fields(current_acc, expires_in)
    clean_digits = re.sub(r"^(?:62|0)+", "", re.sub(r"\D", "", fallback_identifier or ""))
    phone_val = f"62{clean_digits}" if clean_digits and "@" not in (fallback_identifier or "") else None

    session = {
        "access_token": current_acc,
        "refresh_token": current_ref,
        "cookie": cookie_header,
        "device_id": device_id,
        "expires_at": expires_at,
        "token_ttl_seconds": ttl_seconds,
        "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    if phone_val:
        session["phone_number"] = phone_val
    if fallback_identifier and "@" in fallback_identifier:
        session["email"] = fallback_identifier.strip()
    if ua:
        session["user_agent"] = ua
    return session


def write_state(state_file: str, state: dict) -> None:
    tmp_path = f"{state_file}.tmp"
    try:
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(state, f)
        try:
            os.chmod(tmp_path, 0o600)
        except Exception:
            pass
        os.replace(tmp_path, state_file)
    except Exception as e:
        log(f"gagal menulis state ({state_file}): {e}")


def read_and_consume_command(command_file: str):
    if os.path.exists(command_file):
        try:
            with open(command_file, "r", encoding="utf-8") as f:
                data = json.load(f)
            try:
                os.remove(command_file)
            except Exception:
                pass
            return data
        except Exception:
            return None
    return None


def debug_screenshot(page, path: str) -> None:
    if os.environ.get("KAIGOBIZ_DEBUG_SCREENSHOTS") == "1":
        try:
            page.screenshot(path=path)
        except Exception:
            pass


def accept_cookies_if_present(page) -> None:
    try:
        cookie_btn = page.query_selector("#onetrust-accept-btn-handler")
        if cookie_btn and cookie_btn.is_visible():
            cookie_btn.click()
            time.sleep(0.4)
    except Exception:
        pass


def select_whatsapp_channel(page) -> bool:
    wa_selectors = [
        "button:has-text('WhatsApp')",
        "label:has-text('WhatsApp')",
        "[role='button']:has-text('WhatsApp')",
        "[role='radio']:has-text('WhatsApp')",
        "a:has-text('WhatsApp')",
    ]
    for sel in wa_selectors:
        try:
            el = page.query_selector(sel)
            if el and el.is_visible():
                el.click()
                time.sleep(0.6)
                return True
        except Exception:
            pass
    return False


def fill_otp_value(page, otp_code: str) -> None:
    single_input = page.query_selector("#auth-otp-input, input[name='otp']")
    if single_input and single_input.is_visible():
        single_input.click()
        time.sleep(0.2)
        single_input.fill(otp_code)
        return

    otp_boxes = page.query_selector_all("input[autocomplete='one-time-code'], input[type='tel'], input[inputmode='numeric']")
    visible_boxes = [el for el in otp_boxes if el.is_visible()]
    if len(visible_boxes) >= len(otp_code) and len(otp_code) > 1:
        for idx, ch in enumerate(otp_code):
            visible_boxes[idx].click()
            visible_boxes[idx].fill(ch)
            time.sleep(0.05)
        return

    all_inputs = [el for el in page.query_selector_all("input") if el.is_visible()]
    if all_inputs:
        all_inputs[0].click()
        time.sleep(0.2)
        all_inputs[0].fill(otp_code)


def run_email_password_login(context, page, intercepted: dict, email: str, password: str, state_file: str) -> None:
    log("navigating to email login page...")
    try:
        page.goto("https://portal.gofoodmerchant.co.id/auth/login/email", wait_until="domcontentloaded", timeout=20000)
    except Exception as e:
        log(f"email login goto warning: {e}")

    if "/auth/login" not in page.url:
        existing_session = extract_browser_session(context, page, intercepted, email)
        if existing_session:
            write_state(state_file, {"status": "already_authenticated", "session": existing_session})
            debug_screenshot(page, "gobiz-login-success.png")
            return

    accept_cookies_if_present(page)

    try:
        log("waiting for email input...")
        email_selector = (
            "input[type='email'], "
            "input[name='email'], "
            "input[name*='email' i], "
            "input[placeholder*='email' i]"
        )
        email_el = page.wait_for_selector(email_selector, state="visible", timeout=15000)
        email_el.click()
        email_el.fill(email)
        time.sleep(0.3)

        lanjut_btn = page.query_selector("button:has-text('Lanjut')")
        if lanjut_btn:
            log("clicking Lanjut on email step...")
            lanjut_btn.click()
        else:
            page.keyboard.press("Enter")
    except Exception as e:
        write_state(state_file, {"status": "error", "message": f"Gagal mengisi email: {str(e)}"})
        debug_screenshot(page, "gobiz-login-error.png")
        return

    try:
        log("waiting for password input...")
        password_selector = (
            "input[type='password'], "
            "input[name='password'], "
            "input[name*='password' i], "
            "input[placeholder*='password' i]"
        )
        password_el = page.wait_for_selector(password_selector, state="visible", timeout=15000)
        password_el.click()
        password_el.fill(password)
        time.sleep(0.3)

        masuk_btn = (
            page.query_selector("button:has-text('Masuk')")
            or page.query_selector("button[type='submit']")
        )
        if masuk_btn:
            log("clicking Masuk on password step...")
            masuk_btn.click()
        else:
            page.keyboard.press("Enter")

        for _ in range(16):
            time.sleep(0.5)
            if intercepted.get("access_token") or "/auth/login" not in page.url:
                break

        session = extract_browser_session(context, page, intercepted, email)
        if session:
            write_state(state_file, {"status": "success", "session": session})
            debug_screenshot(page, "gobiz-login-success.png")
            print("LOGIN_SUCCESS", flush=True)
            return

        err_el = page.query_selector("[role='alert'], .error, .sc-fznZeY, .toast")
        err_text = err_el.inner_text().strip() if err_el else "Login email/password gagal atau butuh verifikasi tambahan"
        debug_screenshot(page, "gobiz-login-error.png")
        write_state(state_file, {"status": "error", "message": err_text})
    except Exception as e:
        debug_screenshot(page, "gobiz-login-error.png")
        write_state(state_file, {"status": "error", "message": f"Kesalahan login password: {str(e)}"})


def main():
    parser = argparse.ArgumentParser(description="GoBiz Camoufox OTP, email/password, and silent session worker")
    parser.add_argument("identifier", nargs="?", default="")
    parser.add_argument("--phone", dest="phone_flag", default="")
    parser.add_argument("--email", dest="email_flag", default="")
    parser.add_argument("--password", dest="password_flag", default="")
    parser.add_argument("--channel", default="whatsapp")
    parser.add_argument("--profile-dir", dest="profile_dir", default="")
    parser.add_argument("--state-file", default=DEFAULT_STATE_FILE)
    parser.add_argument("--command-file", default=DEFAULT_COMMAND_FILE)
    parser.add_argument("--refresh-only", action="store_true")
    args = parser.parse_args()

    state_file = args.state_file
    command_file = args.command_file
    otp_channel = (args.channel or "whatsapp").strip().lower()

    raw_identifier = (args.email_flag or args.phone_flag or args.identifier or "").strip()
    is_email_mode = bool(args.email_flag) or ("@" in raw_identifier)
    email_val = raw_identifier if is_email_mode else ""
    password_val = os.environ.get("KAIGOBIZ_LOGIN_PASSWORD") or args.password_flag or ""

    full_phone = "" if is_email_mode else format_id_phone(raw_identifier)
    phone_body = "" if is_email_mode else format_id_phone_body(raw_identifier)

    if not args.refresh_only:
        if is_email_mode:
            if not email_val or not password_val:
                write_state(state_file, {"status": "error", "message": "Email dan password wajib diisi"})
                return
        elif not full_phone or not phone_body:
            write_state(state_file, {"status": "error", "message": "Nomor handphone wajib diisi"})
            return

    profile_dir = args.profile_dir.strip() if args.profile_dir else os.path.join(os.getcwd(), ".camoufox-profile")
    os.makedirs(profile_dir, exist_ok=True)

    if not args.refresh_only and os.path.exists(command_file):
        try:
            os.remove(command_file)
        except Exception:
            pass

    mode_label = "email_password" if is_email_mode else "otp"
    target_label = email_val if is_email_mode else full_phone
    write_state(state_file, {"status": "starting", "pid": os.getpid(), "mode": mode_label, "target": target_label, "channel": otp_channel})
    log(f"starting worker (pid={os.getpid()}, refresh_only={args.refresh_only}, mode={mode_label}, channel={otp_channel})")
    intercepted = {}

    with Camoufox(headless=True, persistent_context=True, user_data_dir=profile_dir) as context:
        page = context.pages[0] if context.pages else context.new_page()
        page.set_default_timeout(15000)

        def handle_response(response):
            if "/goid/login/request" in response.url and response.status in (200, 201):
                try:
                    res_json = response.json()
                    data = res_json.get("data", res_json)
                    ch = data.get("channel")
                    if not ch and isinstance(data.get("otp_channels"), list) and data["otp_channels"]:
                        first_ch = data["otp_channels"][0]
                        ch = first_ch.get("channel") if isinstance(first_ch, dict) else str(first_ch)
                    if ch:
                        intercepted["channel"] = str(ch)
                        log(f"intercepted OTP channel: {intercepted['channel']}")
                except Exception:
                    pass

            if "/goid/token" in response.url and response.status == 200:
                try:
                    res_json = response.json()
                    data = res_json.get("data", res_json)
                    acc = data.get("access_token")
                    ref = data.get("refresh_token", "")
                    exp_in = data.get("expires_in")
                    for h_name, h_val in response.headers.items():
                        if h_name.lower() == "set-cookie" and "refresh_token=" in h_val:
                            try:
                                part = h_val.split("refresh_token=")[1].split(";")[0].strip()
                                if part:
                                    ref = part
                            except Exception:
                                pass
                    if acc:
                        intercepted["access_token"] = acc
                        intercepted["refresh_token"] = ref
                        if exp_in is not None:
                            intercepted["expires_in"] = exp_in
                        log("intercepted fresh access_token")
                except Exception:
                    pass

        page.on("response", handle_response)

        if args.refresh_only:
            log("navigating to portal for silent refresh...")
            try:
                page.goto("https://portal.gofoodmerchant.co.id/", wait_until="domcontentloaded", timeout=20000)
            except Exception as e:
                log(f"refresh goto warning: {e}")

            for _ in range(10):
                time.sleep(1)
                if "/auth/login" in page.url or intercepted.get("access_token"):
                    break

            if "/auth/login" in page.url:
                write_state(state_file, {"status": "relogin_required", "message": "Sesi browser sudah logout atau kedaluwarsa"})
                return

            session = extract_browser_session(context, page, intercepted, raw_identifier)
            if not session:
                write_state(state_file, {"status": "relogin_required", "message": "Token aktif tidak ditemukan di profil browser"})
                return

            write_state(state_file, {"status": "success", "session": session})
            return

        if is_email_mode:
            run_email_password_login(context, page, intercepted, email_val, password_val, state_file)
            return

        log("navigating to login page...")
        try:
            page.goto("https://portal.gofoodmerchant.co.id/auth/login", wait_until="domcontentloaded", timeout=20000)
        except Exception as e:
            log(f"login goto warning: {e}")

        if "/auth/login" not in page.url:
            existing_session = extract_browser_session(context, page, intercepted, raw_identifier)
            if existing_session:
                write_state(state_file, {"status": "already_authenticated", "session": existing_session})
                debug_screenshot(page, "gobiz-login-success.png")
                return

        accept_cookies_if_present(page)

        try:
            log("waiting for phone input...")
            phone_selector = (
                "input[name='phone'], "
                "input[name*='phone' i], "
                "input[type='tel'], "
                "input[inputmode='tel'], "
                "input[inputmode='numeric'], "
                "input[placeholder*='812'], "
                "input[placeholder*='nomor' i], "
                "input[placeholder*='hp' i]"
            )
            phone_el = page.wait_for_selector(phone_selector, state="visible", timeout=15000)
            phone_el.click()
            phone_el.fill(phone_body)
            time.sleep(0.3)

            if otp_channel != "sms":
                select_whatsapp_channel(page)

            lanjut_btn = page.query_selector("button:has-text('Lanjut')")
            if lanjut_btn:
                log("clicking Lanjut...")
                lanjut_btn.click()
            else:
                page.keyboard.press("Enter")

            time.sleep(1.2)
            if otp_channel != "sms" and not page.query_selector("#auth-otp-input, input[name='otp']"):
                select_whatsapp_channel(page)
        except Exception as e:
            if "/auth/login" not in page.url:
                existing_session = extract_browser_session(context, page, intercepted, raw_identifier)
                if existing_session:
                    write_state(state_file, {"status": "already_authenticated", "session": existing_session})
                    return
            write_state(state_file, {"status": "error", "message": f"Gagal mengisi nomor telepon: {str(e)}"})
            debug_screenshot(page, "gobiz-login-error.png")
            return

        try:
            log("waiting for OTP input...")
            page.wait_for_selector("#auth-otp-input, input[name='otp'], input[autocomplete='one-time-code']", timeout=15000)
            resolved_channel = intercepted.get("channel") or ("WHATSAPP" if otp_channel != "sms" else "SMS")
            write_state(
                state_file,
                {
                    "status": "otp_sent",
                    "pid": os.getpid(),
                    "phone": full_phone,
                    "channel": resolved_channel,
                },
            )
            debug_screenshot(page, "gobiz-otp-sent.png")
            print("OTP_SENT_READY", flush=True)
            log(f"OTP ready via {resolved_channel}")
        except Exception as e:
            error_el = page.query_selector("[role='alert'], .error, .sc-fznZeY")
            msg = error_el.inner_text() if error_el else str(e)
            write_state(state_file, {"status": "error", "message": f"Gagal meminta OTP: {msg}"})
            debug_screenshot(page, "gobiz-login-error.png")
            return

        start_wait = time.time()
        otp_received = None
        while time.time() - start_wait < 180:
            cmd = read_and_consume_command(command_file)
            if cmd and cmd.get("otp"):
                otp_received = re.sub(r"\D", "", str(cmd.get("otp"))).strip()
                break
            time.sleep(0.5)

        if not otp_received:
            write_state(state_file, {"status": "error", "message": "Waktu verifikasi OTP habis (timeout 3 menit)"})
            return

        write_state(state_file, {"status": "verifying"})
        log("submitting OTP...")

        try:
            fill_otp_value(page, otp_received)
            time.sleep(0.4)

            verify_btn = (
                page.query_selector("#verify-otp-button")
                or page.query_selector("button:has-text('Masuk')")
                or page.query_selector("button[type='submit']")
            )
            if verify_btn and verify_btn.is_enabled():
                verify_btn.click()
            else:
                page.keyboard.press("Enter")

            for _ in range(10):
                time.sleep(0.5)
                if intercepted.get("access_token") or "/auth/login" not in page.url:
                    break

            session = extract_browser_session(context, page, intercepted, raw_identifier)
            if session:
                write_state(state_file, {"status": "success", "session": session})
                debug_screenshot(page, "gobiz-login-success.png")
                print("LOGIN_SUCCESS", flush=True)
                return

            err_el = page.query_selector("[role='alert'], .error, .sc-fznZeY, .toast")
            err_text = err_el.inner_text() if err_el else "Kode OTP salah atau tidak valid"
            debug_screenshot(page, "gobiz-otp-error.png")
            write_state(state_file, {"status": "error", "message": err_text})

        except Exception as e:
            debug_screenshot(page, "gobiz-otp-error.png")
            write_state(state_file, {"status": "error", "message": f"Kesalahan verifikasi OTP: {str(e)}"})


if __name__ == "__main__":
    main()
