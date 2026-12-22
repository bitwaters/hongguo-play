"""Permission, delayed response and release cases. Use the same local audible fixture."""
import os
import shutil
import sys
from playwright.sync_api import sync_playwright

ACTIVE = ".deck[aria-hidden=false] video"
with sync_playwright() as pw:
    browser = pw.chromium.launch(
        executable_path=os.getenv("CHROME_BIN") or shutil.which("chromium") or shutil.which("google-chrome"),
        args=["--autoplay-policy=no-user-gesture-required", "--disable-background-networking"],
    )
    for scenario in ("pause", "seek", "quality", "skip", "slow", "denied", "pending"):
        tab = browser.new_page(viewport={"width": 1024, "height": 720})
        tab.set_default_timeout(12000)
        errors, opens, pending, reports = [], [], [], []
        tab.on("pageerror", lambda e: errors.append(str(e)))
        tab.add_init_script("""window.workers=0;
          window.Worker=class extends Worker {
            constructor(...args){super(...args);workers++}
            terminate(){super.terminate();workers--}
          }""")
        def watch(req):
            if req.url.endswith("/playbacks") and req.method == "POST":
                opens.append(req.post_data_json)
            if req.url.endswith("/measurement"):
                reports.append(req.post_data_json)
        tab.on("request", watch)
        if scenario == "slow":
            tab.route("**/authorize", lambda route: pending.append(route))
        if scenario == "denied":
            tab.route("**/authorize", lambda route: route.fulfill(status=404, json={"errorCode":"NOT_FOUND"}))
        with tab.expect_request("**/authorize"):
            tab.goto(sys.argv[1] + "/watch/10001/ep1")
        tab.wait_for_timeout(100)
        assert len(reports) == len(opens) == 1
        assert tab.evaluate("""async()=>new Promise(resolve=>{
          const req=indexedDB.open("hongguo-desktop");
          req.onsuccess=()=>{const q=req.result.transaction("local").objectStore("local").get("v1");
            q.onsuccess=()=>resolve(!q.result.progress["10001"]?.ep2)}
        })""")
        tab.mouse.move(321, 208)
        if scenario in ("pause", "seek", "quality"):
            if scenario == "pause":
                tab.locator(ACTIVE).evaluate("v=>v.pause()")
            if scenario == "seek":
                tab.locator(ACTIVE).evaluate("v=>v.currentTime=1")
            if scenario == "quality":
                tab.locator(".pop button").filter(has_text="自动").first.click()
                tab.get_by_text("320p", exact=True).click()
            tab.wait_for_function("()=>!document.querySelector('video[data-standby]')")
            assert len(opens)==1
        elif scenario == "skip":
            tab.locator('[aria-label="下一集"]').click()
            tab.wait_for_url("**/ep2")
            tab.locator('[aria-label="下一集"]').click()
            tab.wait_for_url("**/ep3")
            tab.wait_for_function("()=>document.querySelector('.deck[aria-hidden=false] video').currentTime>.2")
            assert opens[-1]["episodeId"]=="ep3"
        else:
            if scenario == "pending":
                tab.route("**/playbacks",lambda route:pending.append(route),times=1)
            tab.wait_for_url("**/ep2")
            tab.wait_for_function("()=>document.querySelector('.deck[aria-hidden=false] video').currentTime>.35")
            assert bool(opens[-1].get("activate"))==(scenario=="pending")
            if scenario=="pending":
                assert len(reports)==1 and len(pending)==1
                pending.pop().continue_()
            tab.wait_for_timeout(180)
            assert len(reports)==2
        for route in pending:
            route.abort()
        tab.evaluate("()=>window.dispatchEvent(new Event('pagehide'))")
        tab.wait_for_function("()=>workers===0 && !document.querySelector('video[src]')")
        assert not errors, errors
        print("PASS", scenario)
        tab.close()
    browser.close()
