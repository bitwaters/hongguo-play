"""Audible local loopback check. Capture the decoded tone, not the playing event."""
import json
import os
import shutil
import sys

from playwright.sync_api import sync_playwright

CODEC = os.getenv("TEST_CODEC", "h264")
COUNT = int(os.getenv("TRANSITIONS", "5"))
MODE = ("server" if os.getenv("NEXT_READAHEAD") == "0" else
        "bytes" if os.getenv("NEXT_DECODE") == "0" else "ready")
PROBE = """
() => {
  const ctx = new AudioContext({sampleRate:48000});
  const meter = ctx.createScriptProcessor(512,2,1);
  const merge=ctx.createChannelMerger(2);
  merge.connect(meter); meter.connect(ctx.destination);
  const active=()=>document.querySelector('.deck[aria-hidden=false] video');
  const videos=[...document.querySelectorAll('.deck video')];
  const trace=window.trace={breaks:[],edges:[],picture:[],overlap:0,prompts:0,blank:0,controls:0};
  let pos=0,last=-1,gap=0,ended=0;
  videos.forEach((v,i)=>{
    const src=ctx.createMediaElementSource(v);
    src.connect(merge,0,i);
    v.addEventListener("ended",()=>{ended=performance.now();trace.edges.push(pos);gap=-1});
    v.addEventListener("playing",()=>{if(gap===-1)gap=performance.now()});
  });
  meter.onaudioprocess=e=>{
    const l=e.inputBuffer.getChannelData(0),r=e.inputBuffer.getChannelData(1);
    for(let i=0;i<l.length;i++,pos++){
      const a=Math.abs(l[i])>.002,b=Math.abs(r[i])>.002;
      if(a && b)trace.overlap++;
      if(a||b){
        if(last>=0 && pos-last>96)trace.breaks.push([last,pos,+((pos-last-1)/48).toFixed(1)]);
        last=pos;
      }
    }
    trace.samples=last;
  };
  function check(){
    if(ended){
      const v=active();
      const stage=document.querySelector(".stage");
      if(stage && !stage.classList.contains("idle"))trace.controls++;
      if(document.querySelector(".feedback,.transition-status button,.center"))trace.prompts++;
      const c=v.parentElement.querySelector("canvas");
      if(document.querySelector(".still-frame").hidden && !v.ended && v.readyState>=2 &&
         (c.hidden?v.videoWidth:c.width>1)){
        const temp=document.createElement("canvas");
        temp.width=16;temp.height=16;
        const g=temp.getContext("2d");
        g.drawImage(c.hidden?v:c,0,0,16,16);
        if(!g.getImageData(0,0,16,16).data.some((n,i)=>i%4!==3 && n>48))trace.blank++;
        trace.picture.push(Math.round(performance.now()-ended));ended=0;
      }
    }
    requestAnimationFrame(check);
  }
  requestAnimationFrame(check);
  return ctx.resume();
}
"""
with sync_playwright() as pw:
    browser = pw.chromium.launch(
        executable_path=os.getenv("CHROME_BIN") or shutil.which("chromium") or shutil.which("google-chrome"),
        args=["--autoplay-policy=no-user-gesture-required", "--disable-background-networking"],
    )
    tab = browser.new_page(viewport={"width": 800, "height": 600})
    tab.set_default_timeout(14000)
    errors, reports, ranges = [], [], {}
    tab.on("pageerror", lambda e: errors.append(str(e)))
    tab.on("response", lambda r: print("unexpected", r.status, r.url.split("/")[-1][:12]) if r.status >= 400 else None)

    def observe(req):
        if req.url.endswith("/measurement"):
            reports.append(req.post_data_json)
            print("frame", reports[-1])
        if "/stream/" in req.url and req.method == "GET":
            key = (req.url, req.headers.get("range"))
            ranges[key] = ranges.get(key, 0) + 1
    tab.on("request", observe)
    tab.goto(sys.argv[1] + "/watch/10001/ep1")
    tab.wait_for_function("()=>document.querySelector('.deck[aria-hidden=false] video')?.currentTime>.1")
    tab.evaluate(PROBE)
    tab.locator('.stage [aria-label="浏览器全屏"]').click()
    try:
        for i in range(2, COUNT+2):
            tab.wait_for_url("**/ep" + str(i))
            tab.wait_for_function("n=>trace.picture.length>=n && document.querySelector('.deck[aria-hidden=false] video').currentTime>.45", arg=i-1)
        trace = tab.evaluate("trace")
        spans = trace.pop("breaks")
        trace["sound"] = [max((ms for l, r, ms in spans if l-9600 <= edge <= r+9600), default=0)
                          for edge in trace.pop("edges")]
        print(CODEC, MODE, json.dumps(trace))
        assert trace["samples"] > 48000 and len(reports) == COUNT+1, errors
        assert not errors and tab.evaluate("!!document.fullscreenElement"), errors
        assert not trace["overlap"] and not trace["blank"]
        assert all(r["path"] == ("hevc.js" if CODEC=="hevc" else "native") for r in reports)
        assert all(r["handoff"] == MODE for r in reports[1:]), [r["handoff"] for r in reports]
        if MODE == "ready":
            assert not trace["prompts"] and not trace["controls"]
        assert max(ranges.values()) == 1, "duplicate read"
    finally:
        print("errors", errors, "ranges", len(ranges))
        browser.close()
