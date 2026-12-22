"""Offline checks against the built app and synthetic media. See docs/development.md."""
import os
import shutil
import sys

from playwright.sync_api import expect, sync_playwright

BASE = sys.argv[1]


def library(page):
    page.set_viewport_size({"width": 320, "height": 740})
    page.goto(BASE + "/browse")
    chips = page.locator(".themes .chips")
    chips.get_by_text("奇幻", exact=True).click()
    expect(chips.locator(".act")).to_have_text("奇幻")
    assert chips.evaluate("""e => {
      const a=e.querySelector('.act').getBoundingClientRect(), b=e.getBoundingClientRect();
      return a.left>=b.left-1 && a.right<=b.right+1
    }""")
    page.locator(".find input").fill("星海")
    page.locator(".find input").press("Enter")
    page.locator(".more").click()
    tiles = page.locator(".grid .tile")
    expect(tiles).to_have_count(48)
    chips.get_by_text("奇幻", exact=True).click()
    expect(tiles).to_have_count(1)
    expect(tiles.first).to_contain_text("第25季")
    expect(page.locator(".page-title")).to_contain_text("48 部 · 符合 1 部")
    page.locator(".reset").click()
    expect(tiles).to_have_count(48)
    page.locator(".find input").click()
    expect(page.locator(".search-history")).to_be_in_viewport(ratio=1)
    page.keyboard.press("Escape")
    expect(page.locator(".search-history")).to_have_count(0)
    page.goto(BASE + "/rank?genre=comic_series")
    expect(tiles).to_have_count(24)
    for width in (320, 390, 1043):
        page.set_viewport_size({"width": width, "height": 740})
        assert page.locator(".grid .cover").evaluate_all("""cards => cards.every(card =>
          !card.querySelector('.kind,.season-badge') &&
          card.querySelector('b').getBoundingClientRect().right <=
          card.querySelector('span').getBoundingClientRect().left)"""), width
    tiles.first.locator(".art").click()
    expect(page.locator(".episodes button").first).to_be_visible()
    expect(page.locator(".season-strip a")).to_have_count(2)
    expect(page.locator('.season-strip a[aria-current="page"]')).to_contain_text("第 1 季")
    page.locator('.season-strip a').last.click()
    expect(page.locator('.season-strip a[aria-current="page"]')).to_contain_text("第 2 季")
    page.locator('.season-strip a').first.click()
    expect(page.locator('.season-strip a[aria-current="page"]')).to_contain_text("第 1 季")
    expect(page.locator(".episodes .chosen")).to_have_count(0)
    expect(page.locator(".actions button")).to_have_count(2)
    page.locator(".order").click()
    expect(page.locator(".episodes button").first).to_have_text("83")
    page.locator(".actions .secondary").click()
    expect(page.locator(".actions .secondary")).to_have_text("已收藏")
    page.locator('a[href="/favorites"]').click()
    expect(tiles).to_have_count(1)
    tiles.first.hover()
    tiles.first.locator(".favorite").click()
    expect(tiles).to_have_count(0)
    page.get_by_text("撤销", exact=True).click()
    expect(tiles).to_have_count(1)
    print("PASS filters, pagination, ranking, details, favorites")


def watch(page):
    page.set_viewport_size({"width": 1024, "height": 720})
    page.goto(BASE + "/watch/10001/ep1")
    stage = page.locator(".stage")
    screen = page.locator(".screen")
    next_button = stage.locator('[aria-label="下一集"]')
    page.wait_for_function("()=>document.querySelector('.deck[aria-hidden=false] video')?.currentTime > .2")
    screen.dblclick()
    page.wait_for_function("()=>!!document.fullscreenElement")
    expect(page.locator(".stage.idle")).to_be_visible()
    page.evaluate("""() => {
      window.prompts=[];
      const obs = new MutationObserver(() => {
        const text = document.querySelector('.feedback')?.innerText;
        if (text) prompts.push(text);
      });
      obs.observe(document.querySelector('.stage'), {childList:true,subtree:true,characterData:true});
    }""")
    # The final timeupdate can report zero remaining before the ended event.
    with page.expect_response("**/api/v1/prewarm", timeout=12000) as warm:
        page.wait_for_function("()=>document.querySelector('.deck[aria-hidden=false] video').currentTime > 7")
    assert warm.value.json().get("id")
    page.wait_for_function("()=>document.querySelector('.deck[aria-hidden=false] video').currentTime > 10")
    page.evaluate("""() => {
      const v = document.querySelector('.deck[aria-hidden=false] video');
      if (v.ended || v.paused) throw Error("expected active video");
      Object.defineProperty(v, 'currentTime', {value:v.duration, configurable:true});
      try { v.dispatchEvent(new Event('timeupdate')); }
      finally { delete v.currentTime; }
    }""")
    with page.expect_request("**/api/v1/playbacks", timeout=16000) as request:
        page.wait_for_url("**/ep2", timeout=16000)
    assert request.value.post_data_json.get("prewarmId") == warm.value.json()["id"]
    page.wait_for_function("()=>document.querySelector('.deck[aria-hidden=false] video').currentTime > .4")
    expect(page.locator(".stage.idle")).to_be_visible()
    assert not page.evaluate("prompts.some(t=>t.includes('正在准备本集'))"), "cached transition"
    page.mouse.move(245, 210)
    stage.locator(".pick").click()
    page.locator(".season-picker").select_option("10002")
    page.get_by_text("回到播放集", exact=True).click()
    expect(page.locator(".season-picker")).to_have_value("10001")
    expect(page.locator(".episodes .chosen")).to_have_text("2")
    page.locator('[aria-label="关闭选集"]').click()
    next_button.click()
    page.wait_for_url("**/ep3")
    expect(page.locator(".stage.idle")).to_be_visible()
    assert page.evaluate("!!document.fullscreenElement")
    print("PASS fullscreen, prewarm adoption, idle and return to playing season")

    pending = []
    page.route("**/api/v1/playbacks", lambda route: pending.append(route), times=1)
    page.mouse.move(220, 200)
    next_button.click()
    expect(stage.locator(".feedback")).to_be_hidden()
    expect(stage.locator(".still-frame")).to_be_visible()
    cancel = stage.locator('[aria-label="取消切集"]')
    expect(cancel).to_be_visible()
    expect(cancel.locator("span")).to_have_count(0)
    expect(cancel.locator("span")).to_contain_text("等待第 4 集")
    expect(stage.locator(".feedback")).to_be_hidden()
    pending[0].continue_()
    expect(cancel).to_be_hidden()
    expect(stage.locator(".still-frame")).to_be_hidden()
    page.route("**/api/v1/playbacks", lambda r: r.fulfill(
        status=415, json={"errorCode": "UNSUPPORTED", "reason": "测试"}))
    next_button.click()
    page.get_by_text("去选集", exact=True).click()
    expect(page.locator(".episodes .chosen")).to_have_text("5")
    expect(page.locator(".episodes .chosen")).to_be_in_viewport()
    print("PASS slow transition and failure recovery")
    page.set_viewport_size({"width": 320, "height": 720})
    page.locator('a[href="/history"]').click()
    page.locator(".history-filters").get_by_text("未看完", exact=True).click()
    expect(page.locator(".history-day .resume")).to_have_count(1)
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    print("PASS saved progress and narrow history layout")


with sync_playwright() as pw:
    browser = pw.chromium.launch(
        executable_path=os.getenv("CHROME_BIN") or shutil.which("chromium") or shutil.which("google-chrome"),
        args=["--autoplay-policy=no-user-gesture-required", "--disable-background-networking"],
    )
    tab = browser.new_page(locale="zh-CN", reduced_motion="reduce")
    tab.set_default_timeout(7000)
    errors = []
    tab.on("pageerror", lambda error: errors.append(str(error)))
    library(tab)
    watch(tab)
    assert not errors, errors
    browser.close()
