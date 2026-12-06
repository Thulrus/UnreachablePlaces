"""Screenshot after waiting for a selector/text: shot_wait.py URL OUT WAIT_JS [clicks...]"""
import sys
from playwright.sync_api import sync_playwright
url, out, wait_js = sys.argv[1], sys.argv[2], sys.argv[3]
with sync_playwright() as p:
    b = p.chromium.launch(args=["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"])
    pg = b.new_page(viewport={"width": 1400, "height": 900})
    pg.on("pageerror", lambda e: print("pageerror:", e))
    pg.on("console", lambda m: print(m.type, m.text) if m.type in ("error", "warning") and "willReadFrequently" not in m.text else None)
    pg.goto(url)
    pg.wait_for_function(wait_js, timeout=120000)
    for s in sys.argv[4:]:
        if s.startswith("xy:"):
            x, y = map(int, s[3:].split(",")); pg.mouse.click(x, y)
        else:
            pg.click(s)
        pg.wait_for_timeout(2000)
    pg.wait_for_timeout(1500)
    print(pg.eval_on_selector("#region-status", "e => e.textContent"))
    pg.screenshot(path=out); b.close()
