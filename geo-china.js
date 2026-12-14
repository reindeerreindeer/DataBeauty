(function exposeChinaGeography(root) {
  "use strict";

  const commonJS = typeof module === "object" && module.exports;
  let lookup;

  function placeKey(value) {
    return String(value ?? "").normalize("NFKC").toLowerCase().normalize("NFD")
      .replace(/\p{M}/gu, "").replace(/[\s,，、·._/|:：()（）'-]+/g, "").replace(/^(?:中华人民共和国|中国)(?=.)/, "");
  }

  function indexPlaces(data) {
    const cityAliases = new Map();
    const provinceAliases = new Map();
    const provinceNames = new Map();
    for (const [id, name, ...aliases] of data.provinces) {
      provinceNames.set(id, name);
      for (const label of [name, ...aliases]) provinceAliases.set(placeKey(label), id);
    }
    for (const [province, name, lon, lat, ...aliases] of data.cities) {
      const city = { name, lon, lat, province, provinceName: provinceNames.get(province) };
      const keys = new Set([name, ...aliases].flatMap((label) => [placeKey(label), placeKey(label.replace(/市$/, ""))]));
      for (const key of keys) {
        if (!key) continue;
        if (!cityAliases.has(key)) cityAliases.set(key, []);
        cityAliases.get(key).push(city);
      }
    }
    const prefixes = [...provinceAliases.keys()].sort((left, right) => right.length - left.length);
    return { cityAliases, provinceAliases, provinceNames, prefixes };
  }

  function places() {
    if (!lookup) {
      const data = commonJS ? require("./assets/china-cities.js") : root.DataBeautyChinaCities;
      lookup = indexPlaces(data);
    }
    return lookup;
  }

  function resolveProvince(value) {
    const name = placeKey(value);
    if (!name) return { status: "missing" };
    const { provinceAliases, provinceNames } = places();
    const province = provinceAliases.get(name);
    return province ? { status: "matched", province, provinceName: provinceNames.get(province) } : { status: "unmatched" };
  }

  function resolveCity(value, provinceValue) {
    const name = placeKey(value);
    if (!name) return { status: "missing" };
    const { cityAliases, provinceAliases, prefixes } = places();
    const provinceName = placeKey(provinceValue);
    let province = provinceAliases.get(provinceName);
    if (provinceName && !province) return { status: "unmatched" };

    // Prefer an exact match. Strip a district only after a complete municipal suffix.
    const cityFor = text => cityAliases.get(text) ||
      cityAliases.get(text.match(/^(.{1,12}?市).{1,14}(?:区|县|旗)$/u)?.[1]);
    let candidates = cityFor(name);
    if (!candidates) {
      const prefix = prefixes.find((part) => name.startsWith(part) && cityFor(name.slice(part.length)));
      if (prefix) {
        const implied = provinceAliases.get(prefix);
        if (province && province !== implied) return { status: "unmatched" };
        province = implied;
        candidates = cityFor(name.slice(prefix.length));
      }
    }
    const matches = (candidates || []).filter((city) => !province || city.province === province);
    if (matches.length === 1) return { status: "matched", city: matches[0] };
    return { status: matches.length ? "ambiguous" : "unmatched" };
  }

  // Score likely location columns against the same dictionary used for plotting.
  // A weak header alone should never turn an unrelated category into a map.
  function detectFields(choices, sample) {
    const result = { city: -1, province: -1, cityHits: 0, provinceHits: 0 };
    const scores = { city: -1, province: -1 };
    for (const [index, header] of choices) {
      const name = String(header).normalize("NFKC").replace(/[\s_-]/g, "").replace(/\(.*\)$/, "");
      const city = /(?:城市(?:名|名称)?|所在地(?:市)?|市名|地级市|地市|市区|^市$)$/i.test(name) ||
        /(?:^|[\s_-])city(?:[\s_-]?name)?$/i.test(String(header).trim()) ||
        /^(?:shipping|delivery|home|address|birth|destination|origin)?city(?:name)?$/i.test(name);
      const province = /(?:省份?|省名|省级(?:行政区)?|省区|省市自治区|province(?:name)?|^state$)$/i.test(name);
      const possible = city || province || /(?:地区|区域|地址|位置|地名|省市|省市区|地区名称|行政区|region|location|address)$/i.test(name);
      if (!possible) continue;
      let seen = 0, cityHits = 0, provinceHits = 0;
      for (const row of sample) {
        const cell = String(row[index] ?? "").trim();
        if (!cell) continue;
        seen++;
        if (cell.length > 80) continue;
        if (resolveCity(cell).status === "matched") cityHits++;
        if (resolveProvince(cell).status === "matched") provinceHits++;
      }
      const kind = cityHits === provinceHits ? (province ? "province" : "city") :
        cityHits > provinceHits ? "city" : "province";
      if (!city && !province && !cityHits && !provinceHits) continue;
      const hits = kind === "city" ? cityHits : provinceHits;
      const score = hits / Math.max(1, seen) + ((kind === "city" ? city : province) ? .15 : 0);
      if (score > scores[kind]) {
        scores[kind] = score;
        result[kind] = index;
        result[kind + "Hits"] = hits;
      }
    }
    return result;
  }

  function provinceGeometry(geography) {
    const merged = new Map();
    const admin0Names = { TWN: "台湾", HKG: "香港特别行政区", MAC: "澳门特别行政区" };
    for (const feature of geography.features) {
      const { name, admin0 } = feature.properties;
      const province = admin0Names[admin0] ?? resolveProvince(name).provinceName ?? name;
      if (!merged.has(province)) merged.set(province, []);
      const polygons = feature.geometry.type === "Polygon" ? [feature.geometry.coordinates] : feature.geometry.coordinates;
      merged.get(province).push(...polygons);
    }
    return { type: "FeatureCollection", features: [...merged].map(([name, coordinates]) => ({
      type: "Feature", properties: { name }, geometry: { type: "MultiPolygon", coordinates }
    })) };
  }

  const api = { resolveCity, resolveProvince, provinceGeometry, detectFields };
  if (commonJS) module.exports = api;
  else root.DataBeautyGeoChina = api;
})(globalThis);
