"""Screenshot the local dev site: python tools/shot.py URL OUT.png [click_x click_y] [w h]"""
import sys
from playwright.sync_api import sync_playwright

url, out = sys.argv[1], sys.argv[2]
rest = [int(x) for x in sys.argv[3:]]
w, h = (rest[2], rest[3]) if len(rest) >= 4 else (1400, 900)
with sync_playwright() as p:
    b = p.chromium.launch(args=["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"])
    pg = b.new_page(viewport={"width": w, "height": h})
    logs = []
    pg.on("console", lambda m: logs.append(f"{m.type}: {m.text}"))
    pg.on("pageerror", lambda e: logs.append(f"pageerror: {e}"))
    pg.goto(url)
    pg.wait_for_timeout(6000)
    if len(rest) >= 2 and rest[0] >= 0:
        pg.mouse.click(rest[0], rest[1])
        pg.wait_for_timeout(2500)
    pg.screenshot(path=out)
    for l in logs:
        print(l)
    b.close()
