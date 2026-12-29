import React, { useEffect, useMemo, useState } from 'react';
import { companyLogoSources } from '../../lib/companyLogo';

// Session cache for server-resolved logos. Many cards share one company, so the
// lookup runs once per company instead of once per card.
const lookupCache = new Map();

function lookupCompanyLogo(job) {
  const params = new URLSearchParams();
  const company = String(job?.company || '').trim();
  const website = String(job?.companyWebsite || job?.website || job?.companyDomain || job?.companyUrl || '').trim();
  const logo = String(job?.companyLogoUrl || job?.logo || '').trim();
  const applyLink = String(job?.applyLink || job?.sourceUrl || '').trim();
  if (company) params.set('company', company);
  if (website) params.set('website', website);
  if (logo) params.set('logo', logo);
  if (applyLink) params.set('applyLink', applyLink);
  if (job?.id) params.set('jobId', String(job.id));
  if (!company && !website && !logo) return Promise.resolve([]);

  const cacheKey = `${company.toLowerCase()}|${website}|${logo}`;
  if (lookupCache.has(cacheKey)) return lookupCache.get(cacheKey);

  const pending = fetch(`/api/company-logo?${params.toString()}`)
    .then((response) => (response.ok ? response.json() : null))
    .then((data) => (Array.isArray(data?.sources)
      ? data.sources.filter((url) => typeof url === 'string' && /^https?:\/\//i.test(url))
      : []))
    .catch(() => {
      lookupCache.delete(cacheKey);
      return [];
    });
  lookupCache.set(cacheKey, pending);
  return pending;
}

/**
 * Company logo for a job row/card.
 *
 * Sources are tried in order until one loads:
 *   1. the logo the posting itself carried (when it is the employer's logo)
 *   2. the employer's domain logo / favicon guessed on the client
 *   3. verified logo URLs from the server resolver (finds the real company
 *      domain, e.g. "Weekday Works" → weekday.works)
 *   4. the company initial
 */
export default function CompanyLogo({ job, className = 'job-card-company-mark', style }) {
  const staticSources = useMemo(
    () => companyLogoSources(job),
    [job?.applyLink, job?.sourceUrl, job?.companyLogoUrl, job?.logo, job?.company, job?.companyWebsite, job?.website, job?.companyDomain, job?.companyUrl],
  );
  const [extraSources, setExtraSources] = useState([]);
  const [sourceIndex, setSourceIndex] = useState(0);
  const [lookedUp, setLookedUp] = useState(false);

  const allSources = useMemo(() => {
    const merged = [];
    for (const url of [...staticSources, ...extraSources]) {
      if (url && !merged.includes(url)) merged.push(url);
    }
    return merged;
  }, [staticSources, extraSources]);

  // The drawer re-uses this component while switching rows; a failed source
  // from the previous company must not leave the next one on its initial.
  useEffect(() => {
    setSourceIndex(0);
    setExtraSources([]);
    setLookedUp(false);
  }, [staticSources, job?.company, job?.id]);

  useEffect(() => {
    if (lookedUp || sourceIndex < allSources.length) return;
    // Every known logo URL failed (or none was known): ask the server resolver.
    let active = true;
    setLookedUp(true);
    lookupCompanyLogo(job).then((sources) => {
      if (active && sources.length) setExtraSources(sources);
    });
    return () => { active = false; };
  }, [sourceIndex, allSources.length, lookedUp, job]);

  const src = allSources[sourceIndex];
  if (src) {
    return (
      <img
        className={`${className} is-logo`}
        src={src}
        alt=""
        loading="lazy"
        onError={() => setSourceIndex((index) => index + 1)}
        style={style}
      />
    );
  }

  return (
    <div className={className} style={style}>
      {job?.companyMark || job?.company?.[0]?.toUpperCase() || 'J'}
    </div>
  );
}
