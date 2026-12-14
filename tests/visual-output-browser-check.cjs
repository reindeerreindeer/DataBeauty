const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const { chromium } = require(process.env.DATABEAUTY_PLAYWRIGHT || "playwright");
const { unzipSync, strFromU8 } = require("../dist/vendor/fflate-0.8.2.js");

async function main(){
  const b = await chromium.launch({executablePath:process.env.DATABEAUTY_BROWSER,args:["--disable-gpu"]});
  const errors=[];
  try {
    const p=await b.newPage({viewport:{width:1400,height:960},reducedMotion:"reduce"});
    p.setDefaultTimeout(12000);
    p.on("pageerror",err=>errors.push(err.message));
    const shot=async(selector,name)=>{
      if(process.env.DATABEAUTY_SHOTS) await p.locator(selector).screenshot({path:path.join(process.env.DATABEAUTY_SHOTS,"db18-"+name+".png")});
    };
    const download=async button=>{
      const [file]=await Promise.all([p.waitForEvent("download"),button.click()]);
      return fs.readFile(await file.path());
    };
    await p.goto(process.env.DATABEAUTY_URL || pathToFileURL(path.resolve(__dirname,"../dist/index.html")).href,{timeout:90000});
    const table=p.locator("#dataset-view-table");
    await table.locator("[data-dataset-example]").click();
    await table.locator("[data-guide-apply]").click();
    await table.locator("select[name=groupIndex]").selectOption({label:"按 城市 分组"});
    assert.match(await table.locator("[data-run-scope]").innerText(),/41 个值/);
    await table.locator(".dbt-form [type=submit]").click();
    assert.match(await table.locator(".dbt-result").textContent(),/平均绝对误差/);
    await table.locator("[name=operation]").selectOption("geography");
    assert.match(await table.locator("[data-run-scope]").innerText(),/200 行匹配 200/);
    await table.locator(".dbt-form [type=submit]").click();
    assert.match(await table.locator(".dbt-result").textContent(),/识别 550 \/ 550/);
    const plot=p.locator("#dashboard-explorer");
    await p.locator(".main-nav a[href='#dashboard']").click();
    await plot.locator(".explorer-plot[data-chart-type=geoheat]").waitFor();
    assert.equal(await plot.locator("[data-plot-ranking] button").count(),7);
    const colors=await plot.locator(".explorer-plot").evaluate(e=>{
      const canvas=e.querySelector("canvas"), g=canvas.getContext("2d");
      const pixels=g.getImageData(0,0,canvas.width,canvas.height).data;
      const counts={};
      for(let i=0;i<pixels.length;i+=4) {
        const key=pixels[i]*65536+pixels[i+1]*256+pixels[i+2];
        counts[key]=(counts[key]||0)+1;
      }
      const option=echarts.getInstanceByDom(e).getOption();
      return option.visualMap[0].pieces.filter(s=>counts[parseInt(s.color.slice(1),16)]>320).length;
    });
    assert.ok(colors>=2);
    await shot(".plot-layout","regions");
    await plot.locator("[data-plot-role=value]").selectOption({label:"订单金额"});
    await plot.locator("[data-plot-issues]").waitFor();
    assert.match(await plot.locator("[data-plot-status]").innerText(),/数值无效 41/);
    await plot.locator("[data-plot-ranking] button").first().click();
    assert.match(await plot.locator("[data-plot-province-detail]").textContent(),/有效记录/);
    await p.setViewportSize({width:390,height:870});
    await shot(".plot-layout","regions-mobile");
    assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    await p.setViewportSize({width:1400,height:960});
    await plot.locator("[data-plot-role=value]").selectOption("");
    for(const kind of ["bar","line","pie","hist","box","corr","heatmap","bubble","scatter","radar","time","map","geoheat"]) {
      await plot.locator("[data-plot-type]").selectOption(kind);
      await plot.locator('.explorer-plot[data-chart-type="'+kind+'"]').waitFor({timeout:25000});
      assert.equal(await plot.locator(".explorer-plot").getAttribute("data-chart-type"),kind,kind+" "+await plot.locator("[data-plot-status]").textContent());
    }
    await p.locator("#dataset-tab-text").click();
    const t=p.locator("#dataset-view-text");
    await t.locator("[data-dataset-example]").click();
    await t.locator("[data-ti-run]").click();
    const cloud=t.locator("canvas[data-ti-cloud]");
    await cloud.waitFor();
    await shot(".ti-keyword-result","cloud");
    const first=await t.locator("[data-ti-context]").textContent();
    await t.locator("[data-ti-word]").selectOption("1");
    assert.notEqual(await t.locator("[data-ti-context]").textContent(),first);
    const box=await cloud.boundingBox();
    await cloud.click({position:{x:box.width/2,y:box.height/2}});
    assert.equal(await t.locator("[data-ti-word]").inputValue(),"0");
    const key=await t.locator("[data-ti-context] mark").first().textContent();
    await t.locator("[data-ti-exclude]").click();
    await t.locator("[data-ti-undo]").waitFor();
    assert.equal(await t.locator("[name=customStopwords]").inputValue(),key.toLowerCase());
    assert.notEqual(await t.locator("[data-ti-context]").textContent(),first);
    await t.locator("[data-ti-undo]").click();
    await cloud.waitFor();
    assert.equal(await t.locator("[name=customStopwords]").inputValue(),"");
    assert.equal(await t.locator("[data-ti-context]").textContent(),first);
    await t.locator("[name=cloudShape]").selectOption("square");
    await t.locator("[name=cloudBackground]").selectOption("transparent");
    await t.locator("[name=keywordWeight]").selectOption("documents");
    await t.locator("[name=keywordAliases]").fill("展厅=展览|展会");
    await t.locator("[data-ti-run]").click();
    await cloud.waitFor();
    assert.deepEqual(await cloud.evaluate(c=>[c.width,c.height,c.getContext("2d").getImageData(0,0,1,1).data[3]]),[2400,2400,0]);
    const get=key=>download(t.locator('[data-ti-action="text-'+key+'"]'));
    const png=await get("cloud"), svg=await get("svg"), csv=await get("keywords");
    assert.equal(png.readUInt32BE(16),2400);
    assert.ok(svg.toString().includes("<text"));
    assert.ok(csv.toString().includes("覆盖率"));
    const zip=unzipSync(await get("zip"));
    assert.ok(Buffer.from(zip["wordcloud.png"]).equals(png));
    assert.ok(Buffer.from(zip["wordcloud.svg"]).equals(svg));
    assert.ok(Buffer.from(zip["keywords.csv"]).equals(csv));
    await t.locator("[data-dataset-report]").click();
    await p.locator("#report-download-word:enabled").waitFor();
    const html=(await download(p.locator("#report-download-html"))).toString();
    const word=unzipSync(await download(p.locator("#report-download-word")));
    assert.ok(strFromU8(word["word/document.xml"]).includes("关键词词云"));
    assert.ok(html.includes(png.toString("base64")));
    assert.ok(Object.values(word).some(data=>Buffer.from(data).equals(png)));
    await p.setViewportSize({width:390,height:880});
    await shot(".ti-keyword-result","cloud-mobile");
    assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({colors,mapsAndCharts:14,documents:true,cloudPNG:png.length,cloudSVG:svg.length,matchedExports:true,errors}));
  } finally {await b.close();}
}
main().catch(error=>{console.error(error);process.exitCode=1});
