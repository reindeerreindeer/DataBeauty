const test = require("node:test");
const assert = require("node:assert/strict");
const { selectRows, recommendChart, buildChart } = require("../dist/dashboard-explorer.js");
const { runTable, imputationStudy } = require("../dist/dataset-tabular.js");
const { buildReport, renderReportHtml } = require("../dist/reports.js");
const { createWord } = require("../dist/report-word.js");
const { unzipSync, strFromU8 } = require("../dist/vendor/fflate-0.8.2.js");
const analysis = require("../dist/report-analysis.js");
const { inspectText } = require("../dist/media.js");
const { loadTextSources, textRecords, prepareText } = require("../dist/dataset-text-image.js");
const { cloudSvg } = require("../dist/text-keywords.js");
const prepare = (texts, options) => prepareText(texts.map((text, i) => ({ source:"示例", row:i+1, text })), options);

test("sentence and paragraph splitting preserve decimal values and do not split structured cells", async () => {
  const assets = [{ type:"text",name:"test.txt",text:"评分3.5分。推荐！\r\n\r\n稍贵。" },
    { type:"table",name:"structured",table:{ columns:["正文"],rows:[["一。二。"]] } }];
  const records = async recordMode => textRecords(await loadTextSources({assets},{recordMode})).records.map(r=>r.text);
  assert.deepEqual(await records("sentences"),["评分3.5分。","推荐！","稍贵。","一。二。"]);
  assert.deepEqual(await records("paragraphs"),["评分3.5分。推荐！","稍贵。","一。二。"]);
});

test("clean HTML and optional punctuation deduplication preserve first-record evidence", () => {
  const result=prepare(["<b>展览</b>&nbsp;推荐！<script>ignore()</script>","展览\u200b推荐","展览！不推荐"],
    {htmlTags:true,relaxedDedupe:true});
  assert.equal(result.documents[0].cleaned,"展览 推荐!");
  assert.equal(result.documents.length,2);
  assert.equal(result.removed[0].retainedRow,1);
  assert.equal(result.removed[0].row,2);
});

test("protected terms survive overlapping stopwords, aliases highlight actual source terms after masking", () => {
  const result=prepare(["a@b.com AI 人工智能 设备振动诊断", "Artificial intelligence AI"],{
    protectedKeywords:"设备振动",customStopwords:"设备振动诊断",redactContacts:true,
    keywordAliases:"人工智能=AI|Artificial intelligence", keywordMinDocuments:2});
  assert.deepEqual(result.keywords.terms.map(t=>[t.token,t.count,t.documents]),[["人工智能",4,2],["设备振动",1,1]]);
  assert.deepEqual(result.keywords.examples.get("人工智能").map(([at,start,end])=>
    result.documents[at].cleaned.slice(start,end)),["ai","artificial intelligence"]);
  assert.ok(result.documents[0].tokens.includes("设备振动"));
  assert.throws(()=>prepare(["测试"],{keywordAliases:"测试=demo\n试用=demo"}),/多个标准词/);
});

test("a repeated term in a single record cannot dominate document coverage", () => {
  const texts=["cloud cloud cloud cloud view","view wide","view narrow"];
  assert.equal(prepare(texts,{keywordWeight:"documents"}).keywords.terms[0].token,"view");
  assert.equal(prepare(texts,{keywordWeight:"tfidf"}).keywords.terms[0].token,"cloud");
  assert.deepEqual(prepare(texts,{keywordMinDocuments:2}).keywords.terms,[{token:"view",count:3,documents:3}]);
  const svg=cloudSvg([{x:40,baseline:50,size:16,color:"#fff",halfWidth:50,token:"<Hi> & \"Bye\""}],{cloudBackground:"transparent"});
  assert.ok(!svg.includes("<rect") && svg.includes("&lt;Hi&gt; &amp; &quot;Bye&quot;"));
});

test("grouped numeric imputation cannot silently replace malformed nonempty readings", () => {
  const data={columns:["组","读数"],rows:[["A",1],["A",2],["A","异常标签"]]};
  assert.throws(()=>runTable(data,{ operation:"impute",groupIndex:0,columns:[1],minGroup:1 }),/第 3 行.*非数值/);
});

test("recognized Chinese cities outrank coordinates until the user binds a coordinate", () => {
  const columns = ["收货城市", "经度", "纬度", "销售额"];
  const rows = selectRows([["中国浙江省杭州市西湖区",120,30,"1,000"],["深圳市南山区",114,22,50],["北京",116,40,0],
    ["未知",1,1,4],["",2,1,5],["宁波",120,29,""]], "");
  const config = recommendChart(rows,columns,{ value:3 });
  assert.equal(config.type,"geoheat");
  const chart = buildChart(rows, config, columns);
  assert.deepEqual(chart.ranked.map(r=>[r.name,r.value]),[["浙江省",1000],["广东省",50],["北京市",0]]);
  assert.equal(chart.issues.length,3);
  assert.deepEqual(chart.issues.map(r=>r[0]),[4,5,6]);
  assert.notEqual(chart.ranked[2].color,chart.option.series[0].itemStyle.areaColor);
  assert.notEqual(chart.ranked[2].color,chart.ranked[0].color);
  assert.equal(recommendChart(rows,columns,{row:1,column:2}).locationMode,"coordinates");
  assert.equal(recommendChart(selectRows([["未知",1],["London",2]],""), ["城市","指标"]).type,"bar");
});

test("invalid location inputs leave auditable fields and retain their original row", () => {
  const input={ columns:["city","省份","标准省份"],rows:[["杭州","浙江","old"],["杭州","广东",1],["Taizhou","",2],["","北京",3]] };
  const {table,evidence,audit}=runTable(input,{operation:"geography",cityIndex:0,provinceIndex:1});
  assert.equal(table.rows[0][3],"浙江省");
  assert.equal(table.columns[3],"标准省份 (2)");
  assert.equal(table.rows[0][4],"杭州市");
  assert.equal(table.rows[1][3],null);
  assert.equal(table.rows[2].at(-1),"同名待区分");
  assert.deepEqual(evidence.tables[1].rows.map(r=>r[0]),[2,3,4]);
  assert.equal(audit.added,5);
  assert.deepEqual(table.rows.map(r=>r.slice(0,3)),input.rows);
  assert.throws(()=>runTable(input,{operation:"geography",cityIndex:1,provinceIndex:1}),/不同字段/);
  const missing=selectRows([["未知"]],"");
  assert.throws(()=>buildChart(missing,{type:"geoheat",locationMode:"city",city:0},["城市"]),e=>e.issues[0][0]===1);
});

test("grouped substitution is local, leaves small and unassigned groups untouched and preserves zero", () => {
  const input={columns:["站点","读数","状态"],rows:[["A",0,"好"],["A",0,"好"],["A",5,"差"],[" A ","NA",""],
    ["B",5,"未知"],["B",null,""],["",6,""],["",null,""]]};
  const opts={operation:"impute",groupIndex:0,columns:[1],minGroup:3,indicators:true};
  const {table,audit}=runTable(input,opts);
  assert.deepEqual(table.rows.map(row=>row[1]), [0,0,5,0,5,null,6,null]);
  assert.deepEqual(table.rows.map(row=>row.at(-1)), [0,0,0,1,0,1,0,1]);
  assert.equal(audit.changedRows,1);
  assert.equal(input.rows[3][1],"NA");
  assert.equal(runTable(input,{...opts,method:"mode",columns:[2]}).table.rows[3][2],"好");
  assert.throws(()=>runTable(input,{...opts,columns:[0]}),/分组字段/);
  assert.throws(()=>runTable(input,{...opts,minGroup:0}),/最少有效/);
});

test("estimate errors exclude hidden values and actual gaps from both fits",()=>{
  const rows=[["A",0],["A",0],["A",null],["A",0],["A",0],["A",10],["B",100],["B",100],["B",100],["B",100],["B",90]];
  const s=imputationStudy(rows,1,0);
  assert.deepEqual([s.n,s.training],[2,8]);
  assert.deepEqual(s.scores.map(x=>x.mae),[40,40,10,10]);
  assert.equal(imputationStudy(rows,1,0,5),null);
  assert.equal(runTable({columns:["地","量"],rows},{operation:"impute",groupIndex:0,columns:[1]}).evidence.plots.length,1);
});

test("MAD flags extreme observations without inventing flags for constant or missing values",()=>{
  const input={columns:["x","constant"],rows:[[1,4],[2,4],[3,4],[2,4],[3,4],[100,4],["",4]]};
  const {table,evidence}=runTable(input,{operation:"outliers",rule:"mad",columns:[0,1]});
  assert.deepEqual(table.rows[5],[100,4,1,null]);
  assert.deepEqual(table.rows.at(-1).slice(2),[null,null]);
  assert.match(evidence.findings.join(""),/MAD 为零/);
});

test("heatmap sample counts exclude invalid cells, frequency counts keep them",()=>{
  const rows=selectRows([["A","a",.01],["A","a",""],["B","a",.02]],"");
  const draw=method=>buildChart(rows,{type:"heatmap",x:0,z:1,y:2,method},["x","z","amount"]);
  assert.deepEqual(draw("sum").option.series[0].data[0],[0,0,.01,1]);
  assert.deepEqual(draw("count").option.series[0].data[0],[0,0,2,2]);
  assert.equal(draw("mean").option.visualMap.max,.02);
});

test("report reconciles complete cases, joint gaps, geography and observed holdout scores in both downloads",async()=>{
  const rows=Array.from({length:15},(_,i)=>[i===13?"未知":i%2?"杭州":"上海",i>=13?null:i,i>=12?null:i*2]);
  const report=await buildReport([{id:"one",name:"orders",type:"table",table:{columns:["城市","订单金额","件数"],rows}}]);
  const section=report.sections.find(s=>s.heading==="orders");
  const del=section.assessments.find(item=>item.title.includes("损失多少样本"));
  assert.match(del.evidence,/12 \/ 15.*2 \/ 15/);
  assert.equal(section.tables.find(t=>t.caption.startsWith("地图覆盖")).rows.reduce((sum,r)=>sum+r[1],0),14);
  const xml = strFromU8(unzipSync(new Uint8Array(await createWord(report).arrayBuffer()))["word/document.xml"]);
  for(const result of [renderReportHtml(report),xml]){
    for(const phrase of ["同一行内的缺失组合","使用相同留出行","平均绝对误差","保留后均值","地图覆盖","下一步"]) assert.ok(result.includes(phrase),phrase);
  }
});

test("media checks preserve row/time evidence and only claim sampled observations",()=>{
  const source=(type,info,scan)=>analysis.source({paragraphs:[],findings:[],plots:[],tables:[]},{type,info,name:"media"},{scan});
  const text=source("text",inspectText("ＡＢＣ test\nabc  test\nabc  test"));
  assert.equal(text.tables.find(t=>t.caption.includes("标准化后")).rows.length,1);
  const audio=source("audio",{duration:8,envelope:[0,.005,.6,0]});
  assert.deepEqual(audio.tables.find(t=>t.caption.startsWith("连续低能量")).rows[0],["0","4","4"]);
  const video=source("video",{}, {frames:[{time:3,luminance:.9},{time:1,luminance:.1},{time:4,luminance:.8}]});
  assert.deepEqual(video.tables[0].rows[0],["1","3","+0.8"]);
  const image=source("image",{width:100,height:100,luminance:.5,transparentFraction:0,luminanceBins:[.4,0,0,0,0,.2,0,0,0,.4]});
  assert.ok(image.assessments.some(a=>a.title.includes("阴影和高光")));
  const live=[{name:"A",start:0,end:3},{name:"B",start:1,end:4},{name:"C",start:2,end:5}];
  assert.deepEqual(analysis.alignment({tables:[]},live,live,5,1).tables[0].rows[0],["A","C","1","33.33%"]);
});
