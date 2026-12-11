# UI run with Gemini as the AI provider, then an expired key: settings toggle, Gemini labels/lights, key pop-up.
import time, sys
from playwright.sync_api import sync_playwright
BASE = "http://localhost:8888"
MOCK = """window.__SVS_MOCK_ASR = (async () => { const w = ["Okay so today we count walls", "Picture a wall two units tall", "So to recap here are three steps"]; let i = 0;
  return async (s) => s.length > 32000 ? w[i++ % w.length] : "plus"; })();"""
shots = sys.argv[1] if len(sys.argv) > 1 else "dev/out"
with sync_playwright() as p:
    b = p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-sandbox"])
    ctx = b.new_context(viewport={"width": 1280, "height": 900})
    ctx.add_init_script(MOCK)
    pg = ctx.new_page()
    errs = []
    pg.on("pageerror", lambda e: errs.append(str(e) + " @ " + (e.stack or "")[:400]))
    pg.goto(BASE); pg.wait_for_selector("text=Create the admin account")
    pg.fill("input[name=setupCode]", "letmein"); pg.fill("input[name=name]", "Ben Fedoruk")
    pg.fill("input[name=email]", "benjamin.fedoruk@ontariotechu.ca"); pg.fill("input[name=password]", "a-strong-password")
    pg.click("text=Create admin"); pg.wait_for_selector("text=My videos")
    pg.goto(BASE + "/#/admin/keys"); pg.wait_for_selector("text=Add a key")
    pg.select_option("select[name=provider]", "gemini")
    pg.fill("input[name=label]", "TLC Gemini key"); pg.fill("input[name=key]", "gemini-test-revoked-0123456789abcdefghijkl")
    pg.click("button:has-text('Add key')"); pg.wait_for_selector("text=TLC Gemini key")
    pg.goto(BASE + "/#/admin/settings"); pg.wait_for_selector("text=AI provider")
    pg.check("input[name=aiProvider][value=gemini]"); time.sleep(0.5)
    pg.locator("text=AI provider").scroll_into_view_if_needed()
    pg.screenshot(path=f"{shots}/g1_settings.png", full_page=True)
    pg.click("text=Save settings"); pg.wait_for_selector("text=Settings saved")
    # A non-admin makes a video and hits the expired key
    pg.goto(BASE + "/#/admin/users"); pg.wait_for_selector("text=Add a person")
    pg.goto(BASE + "/#/new"); pg.wait_for_selector("text=Start from your narration"); time.sleep(0.8)
    print("privacy:", pg.inner_text("#privacy"))
    pg.fill("input[name=title]", "Counting with Recurrences")
    pg.set_input_files("input[name=audio]", "dev/fixtures/test_voice7.m4a")
    pg.click("text=Upload and start")
    pg.wait_for_selector("text=Hydrogen", timeout=120000)
    pg.screenshot(path=f"{shots}/g2_running.png")
    print("lights:", pg.inner_text(".lights"))
    pg.wait_for_selector("dialog.keyalert", timeout=120000); time.sleep(0.5)
    pg.screenshot(path=f"{shots}/g3_keyalert_admin.png")
    pg.click("dialog.keyalert >> text=Go to API keys"); pg.wait_for_selector("text=Add a key"); time.sleep(0.5)
    pg.screenshot(path=f"{shots}/g4_keys.png", full_page=True)
    print("errors:", errs)
    b.close()
