const assert = require("node:assert/strict");
const test = require("node:test");
const { buildChart, recommendChart, selectRows, timeIndexAt } = require("../dist/dashboard-explorer.js");

test("row ranges are deduplicated and keep original indices and order", () => {
  const rows = [[11], [22], [33], [44], [55], [66]];
  const chosen = selectRows(rows, "5，3 至 4, 1 – 3");
  assert.deepEqual(chosen.map(item => [item.index, item.row[0]]), [[1, 11], [2, 22], [3, 33], [4, 44], [5, 55]]);
  assert.throws(() => selectRows(rows, "2-7"), /行号/);
});

test("numeric relative time shows seconds consistently in the timeline axis and tooltip", () => {
  const rows = selectRows([[2500, 9], [0, 3], [1250, 7]], "");
  const chart = buildChart(rows, { type: "time", unit: "ms", x: 0, y: 1 }, ["相对时间", "设备读数"]);
  assert.equal(chart.option.xAxis.type, "value");
  assert.equal(chart.option.xAxis.axisLabel.formatter(1250), "1.25");
  assert.match(chart.option.tooltip.formatter([{ dataIndex: 1 }]), /1.25 秒.*第 3 行/);
  assert.deepEqual(chart.playback, [[0, 3, 2], [1250, 7, 3], [2500, 9, 1]]);
  assert.equal(timeIndexAt(chart.playback, 1750), 1);
});

test("explicit timeline semantics preserve ISO and short Unix timestamps as calendar dates", () => {
  const columns = ["时间", "值"];
  const choose = (rows, mode) => buildChart(selectRows(rows, ""), { type: "time", unit: "s", x: 0, y: 1, timeMode: mode }, columns);
  const date = choose([["2026-09-02T12:00:00+08:00", 1], ["2026-09-02T13:00:00+08:00", 2]]);
  assert.equal(date.option.xAxis.type, "time");
  assert.match(date.option.tooltip.formatter([{ dataIndex: 0 }]), /2026-09-02 04:00:00/);
  const epoch = choose([[3600, 1], [7200, 2]], "calendar");
  assert.equal(epoch.option.xAxis.type, "time");
  assert.match(epoch.option.tooltip.formatter([{ dataIndex: 0 }]), /1970-01-01 01:00:00/);
});

test("geographic views require distinct coordinate selections and respect geographic bounds", () => {
  const rows = selectRows([[116.4, 39.9, 7], [121.5, 31.2, 4], [181, 31.2, 9], [100, 92, 10]], "");
  const columns = ["经度", "纬度", "值"];
  const chart = (lon, lat) => buildChart(rows, { type: "geoheat", lon, lat, weight: 2, category: -1 }, columns);
  assert.throws(() => chart(-1, -1), /分别选择经度和纬度/);
  assert.throws(() => chart(2, 2), /分别选择经度和纬度/);
  assert.deepEqual(chart(0, 1).option.series[0].data, [[116.4, 39.9, 7], [121.5, 31.2, 4]]);
});

test("the offline region map groups familiar bilingual country aliases", () => {
  const rows = selectRows([["中国"], ["China"], ["中华人民共和国"], ["俄罗斯"]], "");
  const world = { features: [
    { properties: { name: "People's Republic of China", name_zh: "中华人民共和国" } },
    { properties: { name: "Russia", name_zh: "俄罗斯" } },
  ] };
  const chart = buildChart(rows, { type: "region", category: 0, weight: -1, method: "count" }, ["国家"], world);
  assert.deepEqual(chart.option.series[0].data, [{name: "People's Republic of China", value: 3}, {name: "Russia", value: 1}]);
});

test("the offline China scatter map resolves city names and explains unresolved records", () => {
  const rows = selectRows([
    ["北京", "", 2], ["上海", "", 3], ["杭州市", "浙江省", 1], ["广东省深圳市", "", 4],
    ["Taizhou", "", 5], ["Taizhou", "江苏", 6], ["不存在", "", 10], ["", "", 11],
    ["深圳", "浙江", 3], ["北京", "", "—"],
  ], "");
  const chart = buildChart(rows, { type: "map", locationMode: "city", city: 0, province: 1, weight: 2 }, ["城市", "省份", "数值"]);
  assert.equal(chart.option.geo.map, "databeauty-china");
  assert.deepEqual(chart.diagnostics, { matched: 6, missing: 1, unmatched: 2, ambiguous: 1, invalidWeight: 1 });
  const points = chart.option.series[0].data;
  assert.equal(points.length, 5);
  assert.match(points[0].name, /北京/);
  assert.match(points[1].name, /上海/);
  assert.match(points[2].name, /杭州/);
  assert.match(points[3].name, /深圳/);
  assert.match(points[4].name, /泰州/);
  assert.ok(points[3].value[0] > 113 && points[3].value[0] < 115);
  assert.ok(points[3].value[1] > 22 && points[3].value[1] < 23);
  assert.match(chart.stats, /匹配 6 \/ 10 行.*城市空白 1.*未识别 2.*同名待区分 1.*权重无效 1/);
});

test("the city heatmap sums repeated names and excludes invalid heat weights", () => {
  const rows = selectRows([["上海", 2], ["上海市", 3], ["深圳", -1], ["青岛", ""], ["未知地名", 7]], "");
  const chart = buildChart(rows, { type: "geoheat", locationMode: "city", city: 0, province: -1, weight: 1, heatStyle: "points" }, ["城市", "权重"]);
  assert.equal(chart.option.geo.map, "databeauty-china");
  assert.deepEqual(chart.diagnostics, { matched: 4, missing: 0, unmatched: 1, ambiguous: 0, invalidWeight: 2 });
  const [heat] = chart.option.series;
  assert.equal(heat.type, "heatmap");
  assert.equal(heat.data.length, 1);
  assert.match(heat.data[0].name, /上海/);
  assert.equal(heat.data[0].value[2], 5);
  assert.equal(chart.option.visualMap.max, 5);
});

test("China heatmap shades provinces by joined city or selected province values", () => {
  const rows = selectRows([["杭州市", "浙江", 12], ["宁波", "浙江省", 5], ["广州", "广东", 7], ["苏州", "江苏", ""], ["", "", 8]], "");
  const city = buildChart(rows, { type: "geoheat", locationMode: "city", city: 0, province: 1, weight: 2 }, ["城市", "省份", "销量"]);
  assert.equal(city.option.series[0].map, "databeauty-china-provinces");
  assert.equal(city.option.visualMap.type, "piecewise");
  assert.deepEqual(city.option.series[0].data, [
    { name: "浙江省", value: 17, records: 2 }, { name: "广东省", value: 7, records: 1 }
  ]);
  assert.deepEqual(city.diagnostics, { matched: 4, missing: 1, unmatched: 0, ambiguous: 0, invalidWeight: 1 });
  const province = buildChart(rows, { type: "geoheat", locationMode: "province", province: 1 }, ["城市", "省份", "销量"]);
  assert.equal(province.option.series[0].data.find(({ name }) => name === "浙江省").value, 2);
  assert.match(province.option.tooltip.formatter({ name: "北京市" }), /暂无数据/);
  assert.match(city.option.tooltip.formatter({ name: "浙江省", value: 17, data: { records: 2 } }), /17.*2 条/);
});

test("the province fill geometry groups subregions under their province names", () => {
  const China = require("../dist/geo-china.js");
  const geo = China.provinceGeometry(require("../dist/assets/china-provinces.js"));
  assert.ok(geo.features.find(({ properties }) => properties.name === "香港特别行政区").geometry.coordinates.length > 18);
  assert.ok(geo.features.find(({ properties }) => properties.name === "台湾").geometry.coordinates.length >= 21);
  assert.equal(geo.features.some(({ properties }) => properties.name === "台北市"), false);
  assert.ok(geo.features.find(({ properties }) => properties.name === "浙江省"));
  const recommendation = recommendChart(selectRows([["浙江", 4], ["陕西", 12]], ""), ["省份", "销量"], { value: 1 });
  assert.equal(recommendation.type, "geoheat");
  assert.equal(recommendation.locationMode, "province");
  assert.equal(recommendation.weight, 1);
});

test("city maps report the matching results even when every record is unresolved", () => {
  const rows = selectRows([["Taizhou"], ["未知地名"], [""]], "");
  assert.throws(() => buildChart(rows, { type: "map", locationMode: "city", city: 0, weight: -1 }, ["城市"]),
    /匹配 0 \/ 3 行.*城市空白 1.*未识别 1.*同名待区分 1/);
});

test("city centers without a source administration code still resolve as one place", () => {
  const rows = selectRows([["厦门市"], ["三门峡"]], "");
  const chart = buildChart(rows, { type: "map", locationMode: "city", city: 0 }, ["地市"]);
  assert.equal(chart.diagnostics.matched, 2);
  assert.deepEqual(chart.option.series[0].data.map(({ value }) => value.slice(0, 2)), [
    [118.0819, 24.4798], [111.1929, 34.7808],
  ]);
});

test("recommendation uses coordinate pairs and named Chinese city data", () => {
  const choose = (columns, rows, roles) => recommendChart(selectRows(rows, ""), columns, roles);
  const coordinates = choose(["longitude", "latitude", "金额"], [[116.4, 39.9, 9], [121.5, 31.2, 12]]);
  assert.equal(coordinates.type, "map");
  assert.equal(coordinates.locationMode, "coordinates");
  assert.equal(coordinates.lon, 0);
  assert.equal(coordinates.lat, 1);
  const weighted = choose(["longitude", "latitude", "金额"], [[116.4, 39.9, 9], [121.5, 31.2, 12]], { value: 2 });
  assert.equal(weighted.type, "map");
  assert.equal(weighted.weight, 2);
  const cities = choose(["城市名称", "省份", "数量"], [["武汉", "湖北", 9], ["杭州市", "浙江", 12]]);
  assert.equal(cities.type, "geoheat");
  assert.equal(cities.locationMode, "city");
  assert.equal(cities.city, 0);
  assert.equal(cities.province, 1);
  assert.equal(choose(["city", "quantity"], [["London", 2], ["Paris", 4]]).type, "bar");
});

test("explicit row and column categories control the heatmap even with geographic fields present", () => {
  const columns = ["经度", "纬度", "产品", "渠道", "收入"];
  const rows = selectRows([[116, 40, "甲", "门店", 12], [115, 39, "乙", "线上", 6], [115, 39, "甲", "门店", 8]], "");
  const config = recommendChart(rows, columns, { row: 3, column: 2, value: 4 });
  assert.equal(config.type, "heatmap");
  const chart = buildChart(rows, config, columns);
  assert.deepEqual(chart.option.xAxis.data, ["甲", "乙"]);
  assert.deepEqual(chart.option.yAxis.data, ["门店", "线上"]);
  assert.deepEqual(chart.option.series[0].data, [[0, 0, 10, 2], [1, 1, 6, 1]]);
});

test("chart recommendations distinguish temporal, numeric pair and numeric distribution tasks", () => {
  const choose = (columns, rows, roles) => recommendChart(selectRows(rows, ""), columns, roles);
  const time = choose(["日期", "销量"], [["2026-11-01", 9], ["2026-11-02", 12]]);
  assert.equal(time.type, "time");
  assert.deepEqual([time.x, time.y], [0, 1]);
  const scatter = choose(["品类", "湿度", "温度"], [["甲", 60, 20], ["乙", 55, 19]], { row: 2, column: 1 });
  assert.equal(scatter.type, "scatter");
  assert.deepEqual([scatter.x, scatter.y], [1, 2]);
  const frequency = choose(["销量"], [[9], [12]]);
  assert.equal(frequency.type, "hist");
  assert.equal(frequency.y, 0);
  assert.equal(choose(["地区", "销量"], [["上海", 9], ["杭州", 12]]).type, "geoheat");
  assert.equal(choose(["地区", "销量"], [["一区", 9], ["二区", 12]]).type, "bar");
  const counts = choose(["地区", "销量"], [["上海", 9], ["杭州", 12]], { selected: [0] });
  assert.equal(counts.type, "geoheat");
  assert.equal(counts.method, "count");
});

test("a manual bar uses column categories as distinct series across the row categories", () => {
  const columns = ["行类别", "列类别", "读数"];
  const rows = selectRows([["甲", "旧", 2], ["甲", "新", 6], ["乙", "新", 8], ["甲", "旧", 3]], "");
  const chart = buildChart(rows, { type: "bar", x: 0, z: 1, y: 2, method: "sum" }, columns);
  assert.deepEqual(chart.option.xAxis.data, ["甲", "乙"]);
  assert.deepEqual(chart.option.series.map(item => [item.name, item.data]), [["旧", [5, null]], ["新", [6, 8]]]);
});

test("category filters and original row ranges intersect with numeric time bounds", () => {
  const rows = [["旧", 1], ["新", 2], ["新", 3], ["旧", 4], ["新", "2026-11-03"], ["新", 2.5]];
  const chosen = selectRows(rows, "1-5", {
    category: { field: 0, value: "新" }, time: { field: 1, mode: "numeric", start: "2", end: "3" },
  });
  assert.deepEqual(chosen.map(({ index }) => index), [2, 3]);
  assert.throws(() => selectRows(rows, "", { time: { field: 1, mode: "numeric", start: "5", end: "2" } }), /起点.*终点/);
});

test("calendar filters use UTC, include the whole end date, and interpret declared Unix milliseconds", () => {
  const rows = [
    ["2026-11-03T07:00:00+08:00"], ["2026-11-03T08:00:00+08:00"],
    [Date.UTC(2026, 10, 3, 23, 59, 59, 999)], ["2026-11-04T00:00:00Z"], ["2026-11-33"],
  ];
  const filter = { field: 0, mode: "calendar", unit: "ms", start: "2026-11-03", end: "2026-11-03" };
  assert.deepEqual(selectRows(rows, "", { time: filter }).map(({ index }) => index), [2, 3]);
  assert.throws(() => selectRows(rows, "", { time: { ...filter, start: "123" } }), /日期/);
});

test("locking province color intervals keeps the same color for an unchanged province after filtering", () => {
  const columns = ["城市", "省份", "销量"];
  const records = [["杭州", "浙江", 10], ["宁波", "浙江", 20], ["广州", "广东", 40], ["武汉", "湖北", 20]];
  const config = { type: "geoheat", locationMode: "city", city: 0, province: 1, weight: 2, method: "sum" };
  const all = buildChart(selectRows(records, ""), { ...config, legendMode: "lock" }, columns);
  const filtered = selectRows(records, "1-3");
  const locked = buildChart(filtered, { ...config, legendMode: "lock", legendDomain: all.legendDomain }, columns);
  const followed = buildChart(filtered, config, columns);
  assert.deepEqual(all.legendDomain, [20, 40]);
  assert.deepEqual(locked.legendDomain, [20, 40]);
  assert.deepEqual(locked.option.visualMap.pieces, all.option.visualMap.pieces);
  assert.deepEqual(followed.legendDomain, [30, 40]);
  assert.notDeepEqual(followed.option.visualMap.pieces, all.option.visualMap.pieces);
  assert.equal(locked.option.series[0].data.find(({ name }) => name === "浙江省").value, 30);
});

test("locked color intervals cover values outside a constant reference and keep the displayed values", () => {
  const records = [["浙江", 10], ["浙江", -5], ["广东", 5], ["广东", 0], ["湖北", -8], ["湖北", 13]];
  const config = { type: "geoheat", locationMode: "province", province: 0, weight: 1, legendMode: "lock", legendDomain: [5, 5] };
  const chart = buildChart(selectRows(records, "1,3,5"), config, ["省份", "差值"]);
  assert.deepEqual(chart.legendDomain, [5, 5]);
  assert.deepEqual(chart.option.series[0].data.map(({ value }) => value), [10, 5, -8]);
  const [below, exact, above] = chart.option.visualMap.pieces;
  assert.equal(below.lt, 5);
  assert.equal(exact.value, 5);
  assert.equal(above.gt, 5);
  assert.equal(new Set([below.color, exact.color, above.color]).size, 3);
});

test("the province legend distinguishes adjacent finite values without empty bins", () => {
  const rows = selectRows([["浙江", 1], ["广东", 1.0000000000000002]], "");
  const config = { type: "geoheat", locationMode: "province", province: 0, weight: 1 };
  const chart = buildChart(rows, config, ["省份", "数值"]);
  const pieces = chart.option.visualMap.pieces;
  assert.deepEqual(pieces.map(({ value, label }) => [value, label]), [[1, "1"], [1.0000000000000002, "1.0000000000000002"]]);
  assert.notEqual(pieces[0].color, pieces[1].color);
});

test("province detail reconciles city counts, invalid metrics, and contributing original rows", () => {
  const columns = ["城市", "省份", "销量（件）", "批次"];
  const rows = selectRows([
    ["杭州市", "浙江", 8, "新"], ["杭州", "浙江", 12, "新"], ["", "浙江", 6, "新"],
    ["宁波", "浙江", "—", "新"], ["金华", "浙江", 30, "旧"], ["广州", "广东", 7, "新"],
    ["宁波", "未知", 99, "新"],
  ], "", { category: { field: 3, value: "新" } });
  const config = { type: "geoheat", locationMode: "province", city: 0, province: 1, weight: 2 };
  const chart = buildChart(rows, { ...config, method: "sum" }, columns);
  const detail = chart.provinceDetails("浙江省");
  assert.equal(detail.metric, "销量（件） · 求和");
  assert.deepEqual([detail.value, detail.matched, detail.records, detail.invalid], [26, 4, 3, 1]);
  assert.deepEqual(detail.cities.map(({ name, value, records, invalid }) => [name, value, records, invalid]), [
    ["杭州市", 20, 2, 0], ["城市未提供", 6, 1, 0], ["宁波市", null, 0, 1],
  ]);
  assert.deepEqual(detail.preview.map(({ index, value }) => [index, value]), [[1, 8], [2, 12], [3, 6]]);
  assert.deepEqual(chart.diagnostics, { matched: 5, missing: 0, unmatched: 1, ambiguous: 0, invalidWeight: 1 });
  const mean = buildChart(rows, { ...config, method: "mean" }, columns).provinceDetails("浙江省");
  assert.equal(mean.value, 26 / 3);
  assert.equal(mean.cities[0].value, 10);
  const count = buildChart(rows, { ...config, method: "count" }, columns).provinceDetails("浙江省");
  assert.deepEqual([count.value, count.records, count.invalid], [4, 4, 0]);
});
