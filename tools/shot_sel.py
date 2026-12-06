import sys
from playwright.sync_api import sync_playwright
url, out, sel = sys.argv[1], sys.argv[2], sys.argv[3]
with sync_playwright() as p:
    b = p.chromium.launch(args=["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"])
    pg = b.new_page(viewport={"width": 1400, "height": 900})
    pg.on("pageerror", lambda e: print("pageerror:", e))
    pg.on("console", lambda m: print(m.type, m.text) if m.type == "error" else None)
    pg.goto(url); pg.wait_for_timeout(5000)
    for s in sel.split("||"):
        if s.startswith("wait:"): pg.wait_for_timeout(int(s[5:])); continue
        if s.startswith("xy:"):
            x, y = map(int, s[3:].split(",")); pg.mouse.click(x, y); continue
        pg.click(s)
    pg.wait_for_timeout(3500)
    pg.screenshot(path=out); b.close()
