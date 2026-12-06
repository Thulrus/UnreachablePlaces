"""Draw a polygon in the UI, then switch to 'Highways only' and screenshot."""
import sys
from playwright.sync_api import sync_playwright
url, out = sys.argv[1], sys.argv[2]
with sync_playwright() as p:
    b = p.chromium.launch(args=["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"])
    pg = b.new_page(viewport={"width": 1400, "height": 900})
    pg.on("pageerror", lambda e: print("pageerror:", e))
    print("goto", flush=True); pg.goto(url); pg.wait_for_timeout(5000); print("loaded", flush=True)
    pg.click("#draw-btn", timeout=5000); pg.wait_for_timeout(500); print("draw mode", flush=True)
    for x, y in [(700, 300), (950, 280), (1000, 520), (720, 560)]:
        pg.mouse.click(x, y); pg.wait_for_timeout(250)
    pg.mouse.dblclick(700, 300)
    pg.wait_for_timeout(4000)
    print("hash:", pg.evaluate("location.hash")[:120], "| status:", pg.eval_on_selector("#region-status", "e => e.textContent"), "| drawbar hidden:", pg.eval_on_selector("#draw-bar", "e => e.className"))
    pg.screenshot(path=out.replace(".png", "_dbg.png"))
    pg.wait_for_function("document.querySelector('#region-status').textContent.includes(' s')", timeout=120000)
    print("hash:", pg.evaluate("location.hash")[:80])
    print("1:", pg.eval_on_selector("#region-status", "e => e.textContent"), pg.eval_on_selector("#list li .val", "e => e.textContent"))
    pg.click("#r-sources button[data-v='3']")
    pg.wait_for_timeout(500)
    pg.wait_for_function("document.querySelector('#region-status').textContent.includes(' s')", timeout=120000)
    print("2:", pg.eval_on_selector("#list li .val", "e => e.textContent"), pg.evaluate("location.hash")[-20:])
    pg.wait_for_timeout(1500)
    pg.screenshot(path=out); b.close()
