import type { Site } from "../types";

/** A site picker; `anyLabel` adds a first option for "every site" (value ""). */
export function SiteSelect({
  sites,
  value,
  onChange,
  anyLabel,
  id,
}: {
  sites: Site[];
  value: string;
  onChange(siteId: string): void;
  anyLabel?: string;
  id?: string;
}) {
  return (
    <select id={id} className="form-select" value={value} onChange={(event) => onChange(event.target.value)}>
      {anyLabel !== undefined && <option value="">{anyLabel}</option>}
      {sites.map((site) => (
        <option key={site.id} value={site.id}>
          {site.name}
        </option>
      ))}
    </select>
  );
}
