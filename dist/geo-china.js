(function exposeChinaGeography(root) {
  "use strict";

  const commonJS = typeof module === "object" && module.exports;
  let lookup;

  function placeKey(value) {
    return String(value ?? "").normalize("NFKC").toLowerCase().normalize("NFD")
      .replace(/\p{M}/gu, "").replace(/[\s,，、·._/|:：()（）'-]+/g, "");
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

    let candidates = cityAliases.get(name);
    if (!candidates) {
      const prefix = prefixes.find((part) => name.startsWith(part) && cityAliases.has(name.slice(part.length)));
      if (prefix) {
        const implied = provinceAliases.get(prefix);
        if (province && province !== implied) return { status: "unmatched" };
        province = implied;
        candidates = cityAliases.get(name.slice(prefix.length));
      }
    }
    const matches = (candidates || []).filter((city) => !province || city.province === province);
    if (matches.length === 1) return { status: "matched", city: matches[0] };
    return { status: matches.length ? "ambiguous" : "unmatched" };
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

  const api = { resolveCity, resolveProvince, provinceGeometry };
  if (commonJS) module.exports = api;
  else root.DataBeautyGeoChina = api;
})(globalThis);
