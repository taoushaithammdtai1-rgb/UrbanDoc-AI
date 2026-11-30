import { useEffect, useMemo, useRef, useState } from "react";
import mapWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import { readWorkspace, saveWorkspace } from "./lib/workspace";
import { readLayer, type ProjectLayer, type ZoneFeature } from "./lib/geojsonResource";
import { downloadFile } from "./lib/download";
import "maplibre-gl/dist/maplibre-gl.css";

export type ZoneSelection = { code: string; filename?: string; firstPage?: number };
export type ZoningInventory = { layerId: string; filename: string; polygonCount: number; pointCount: number; codes: string[]; counts: Record<string, number>; uncoded: number };

function isPointFeature(feature: ZoneFeature) {
  return feature.geometry.type === "Point" || feature.geometry.type === "MultiPoint";
}

function zoneCode(feature: ZoneFeature, field?: string) {
  const readCode = (value: unknown) => typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
  if (field) return readCode(feature.properties[field]);
  for (const key of ["zone_code", "code_zone", "libelle", "libellé", "code", "typezone"]) {
    const attribute = Object.keys(feature.properties).find((name) => name.toLowerCase() === key);
    const value = attribute && readCode(feature.properties[attribute]);
    if (value) return value;
  }
  return "";
}

export default function ZoningMap({ projectId, onZoneChange, onInventoryChange, onInventoriesChange, layerId, onLayerChange, filterCode, onFilterChange, layers, onAddResources }: {
  projectId: string;
  layers: ProjectLayer[];
  onAddResources: () => void;
  onZoneChange: (zone: ZoneSelection | undefined) => void;
  onInventoryChange: (inventory: ZoningInventory) => void;
  onInventoriesChange: (inventories: ZoningInventory[]) => void;
  layerId?: string;
  onLayerChange: (id: string) => void;
  filterCode?: string;
  onFilterChange: (code?: string) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const layer = layers.find((item) => item.id === layerId) ?? layers[0];
  const activeLayerId = layer?.id;
  const [codeFields, setCodeFields] = useState<Record<string, string>>({});
  const codeField = activeLayerId ? codeFields[activeLayerId] : undefined;
  const fields = useMemo(() => [...new Set(layer?.data.features.flatMap((feature) =>
    Object.entries(feature.properties).filter(([, value]) => typeof value === "string" || typeof value === "number")
      .map(([name]) => name)) ?? [])].sort(), [layer]);
  const [storageError, setStorageError] = useState("");
  const [selection, setSelection] = useState<{ layerId: string; feature: ZoneFeature }>();
  const selected = selection?.layerId === activeLayerId ? selection?.feature : undefined;
  const [mapError, setMapError] = useState("");
  const displayedLayer = useMemo(() => {
    if (!layer || !filterCode) return layer;
    const features = layer.data.features.filter((feature) => zoneCode(feature, codeField).toUpperCase() === filterCode);
    return features.length ? readLayer(layer.name, { type: "FeatureCollection", features }) : undefined;
  }, [layer, filterCode, codeField]);
  const availableCodes = useMemo(() => [...new Set(layer?.data.features
    .map((feature) => zoneCode(feature, codeField).toUpperCase()).filter(Boolean))].sort(), [layer, codeField]);

  useEffect(() => {
    let active = true;
    void Promise.allSettled(layers.map(async (layer) =>
      [layer.id, await readWorkspace<string>(`layer-code:${projectId}:${layer.id}`)] as const)).then((preferences) => {
      if (active) setCodeFields(Object.fromEntries(preferences.flatMap((preference) =>
        preference.status === "fulfilled" ? [[preference.value[0], preference.value[1] ?? ""]] : [])));
    });
    return () => { active = false; };
  }, [projectId, layers]);

  useEffect(() => {
    const inventories = layers.map((item) => {
      const counts = new Map<string, number>();
      const field = codeFields[item.id];
      for (const feature of item.data.features) {
        const code = zoneCode(feature, field).toUpperCase();
        counts.set(code, (counts.get(code) ?? 0) + 1);
      }
      const pointCount = item.data.features.filter(isPointFeature).length;
      return {
        layerId: item.id, filename: item.name, polygonCount: item.data.features.length - pointCount, pointCount,
        codes: [...counts.keys()].filter(Boolean).sort(), counts: Object.fromEntries(counts), uncoded: counts.get("") ?? 0,
      };
    });
    onInventoriesChange(inventories);
    const active = inventories.find(({ layerId }) => layerId === activeLayerId);
    if (active) onInventoryChange(active);
  }, [layers, activeLayerId, codeFields, onInventoriesChange, onInventoryChange]);

  useEffect(() => {
    const layer = displayedLayer;
    if (!layer || !activeLayerId || !container.current) return;
    const element = container.current;
    let active = true;
    let dispose: (() => void) | undefined;
    void import("maplibre-gl").then(({ Map, NavigationControl, setWorkerUrl }) => {
      if (!active) return;
      setWorkerUrl(new URL(mapWorkerUrl, window.location.href).href);
      const map = new Map({
        container: element,
        style: {
          version: 8,
          sources: { zoning: { type: "geojson", data: layer.data } },
          layers: [
            { id: "background", type: "background", paint: { "background-color": "#15222a" } },
            { id: "zones", type: "fill", source: "zoning", paint: {
              "fill-color": ["case", ["boolean", ["feature-state", "selected"], false], "#f3bd64", "#68cbb7"],
              "fill-opacity": 0.65,
            } },
            { id: "borders", type: "line", source: "zoning", paint: {
              "line-color": "#def5ee", "line-width": 1,
            } },
            { id: "points", type: "circle", source: "zoning", paint: {
              "circle-color": ["case", ["boolean", ["feature-state", "selected"], false], "#f3bd64", "#68cbb7"],
              "circle-radius": 6, "circle-stroke-color": "#def5ee", "circle-stroke-width": 1,
            } },
          ],
        },
        bounds: layer.bounds,
        fitBoundsOptions: { padding: 28, maxZoom: 16 },
        renderWorldCopies: false,
      });
      const revealObserver = element.clientWidth === 0 ? new ResizeObserver(() => {
        if (!element.clientWidth) return;
        map.resize();
        map.fitBounds(layer.bounds, { padding: 28, maxZoom: 16, duration: 0 });
        revealObserver?.disconnect();
      }) : undefined;
      revealObserver?.observe(element);
      dispose = () => {
        revealObserver?.disconnect();
        map.remove();
      };
      map.addControl(new NavigationControl({ showCompass: false }));
      map.on("error", ({ error }) => {
        setMapError(`La carte n’a pas pu afficher la couche GeoJSON. ${error.message}`);
      });
      let previousId: number | undefined;
      map.on("click", ["points", "zones"], (event) => {
        const id = event.features?.[0]?.id;
        if (typeof id !== "number") return;
        const feature = layer.data.features[id];
        if (!feature) return;
        if (previousId !== undefined) map.removeFeatureState({ source: "zoning", id: previousId });
        map.setFeatureState({ source: "zoning", id }, { selected: true });
        previousId = id;
        setSelection({ layerId: activeLayerId, feature });
        const reference = Object.entries(feature.properties).find(([key]) => key.toLowerCase() === "nomfic")?.[1];
        const target = typeof reference === "string" ? reference.match(/^([^/#]+\.pdf)(?:#page=(\d+))?$/i) : null;
        onZoneChange({ code: zoneCode(feature, codeField), filename: target?.[1], firstPage: target?.[2] ? Number(target[2]) : undefined });
      });
      map.on("mouseenter", ["points", "zones"], () => { map.getCanvas().style.cursor = "pointer"; });
      map.on("mouseleave", ["points", "zones"], () => { map.getCanvas().style.cursor = ""; });
    }).catch((error: unknown) => {
      if (active) setMapError(error instanceof Error
        ? `Impossible d’ouvrir la carte. ${error.message}`
        : "Impossible d’ouvrir la carte.");
    });
    return () => { active = false; dispose?.(); };
  }, [activeLayerId, displayedLayer, codeField, onZoneChange]);

  function openLayer(id: string) {
    setMapError("");
    setSelection(undefined);
    onZoneChange(undefined);
    onFilterChange(undefined);
    onLayerChange(id);
  }

  async function selectCodeField(field: string) {
    if (!activeLayerId) return;
    setSelection(undefined);
    onZoneChange(undefined);
    onFilterChange(undefined);
    setStorageError("");
    setCodeFields((previous) => ({ ...previous, [activeLayerId]: field }));
    try {
      await saveWorkspace(`layer-code:${projectId}:${activeLayerId}`, field);
    } catch {
      setStorageError("Le champ de zonage est utilisé, mais il n’a pas pu être enregistré.");
    }
  }

  return (
    <section aria-labelledby="map-heading">
      <h2 id="map-heading">Carte du zonage</h2>
      {!layers.length && <p className="muted">Ajoute un GeoJSON en WGS 84 aux ressources pour afficher la carte.</p>}
      <button type="button" onClick={onAddResources}>Ajouter des ressources</button>
      {layers.length > 1 && (
        <p><label htmlFor="active-layer">Couche ouverte</label>{" "}
          <select id="active-layer" value={layer?.id} onChange={(event) => openLayer(event.target.value)}>
            {layers.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </p>
      )}
      {storageError && <p role="alert">{storageError}</p>}
      {fields.length > 0 && <p><label htmlFor="zone-code-field">Champ du code de zone</label>{" "}
        <select id="zone-code-field" value={codeField ?? ""} onChange={(event) => void selectCodeField(event.target.value)}>
          <option value="">Détection automatique</option>
          {fields.map((field) => <option key={field} value={field}>{field}</option>)}
        </select>
      </p>}
      {availableCodes.length > 0 && <p><label htmlFor="zone-filter">Zone affichée</label>{" "}
        <select id="zone-filter" value={filterCode ?? ""} onChange={(event) => onFilterChange(event.target.value || undefined)}>
          <option value="">Toutes les zones</option>
          {filterCode && !availableCodes.includes(filterCode) && <option value={filterCode}>{filterCode}</option>}
          {availableCodes.map((code) => <option key={code} value={code}>{code}</option>)}
        </select>
      </p>}
      {filterCode && layer && !displayedLayer && <p>Cette zone ne figure pas dans la couche actuelle.</p>}
      {displayedLayer && (
        <>
          <p>{displayedLayer.name} · {displayedLayer.data.features.some(isPointFeature)
            ? `${displayedLayer.data.features.length} objet(s) géographique(s).`
            : `${displayedLayer.data.features.length} polygone(s).`} Clique sur un objet pour le consulter.</p>
          <div ref={container} className="map-canvas" aria-label="Carte interactive du zonage" />
          <div className="map-legend" aria-label="Légende">
            <span>{displayedLayer.data.features.some(isPointFeature) ? "Objets de la couche" : "Polygones de la couche"}</span>
            {selected && <span>Objet sélectionné</span>}
          </div>
          <button type="button" onClick={() => {
            if (!layer) return;
            const data = { ...displayedLayer.data, urbanDocSource: { name: layer.name, id: layer.id, code: filterCode } };
            downloadFile(new Blob([JSON.stringify(data)], { type: "application/geo+json" }),
              `${layer.name.replace(/\.(geo)?json$/i, "")}${filterCode ? "-" + filterCode.replace(/[^\w-]/g, "-") : ""}.geojson`);
          }}>Exporter la couche affichée</button>
          {mapError && <p role="alert">{mapError}</p>}
        </>
      )}
      {selected && (!filterCode || zoneCode(selected, codeField).toUpperCase() === filterCode) && (
        <>
          <h3>{isPointFeature(selected) ? "Point sélectionné" : "Zone sélectionnée"} · {zoneCode(selected, codeField) || "Code absent du fichier"}</h3>
          <dl style={{ textAlign: "left", overflowWrap: "anywhere" }}>
            {Object.entries(selected.properties).map(([name, value]) => (
              <div key={name}><dt><strong>{name}</strong></dt><dd>{typeof value === "string" ? value : JSON.stringify(value)}</dd></div>
            ))}
          </dl>
        </>
      )}
    </section>
  );
}
