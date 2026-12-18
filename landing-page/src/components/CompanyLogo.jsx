import React, { useEffect, useMemo, useState } from 'react';
import { companyLogoSources } from '../lib/companyLogo';

/**
 * Company logo for a job row/card.
 *
 * Sources are tried in order until one loads:
 *   1. the logo the posting itself carried (when it is the employer's logo)
 *   2. the employer's domain logo (from the company name/site, never the ATS)
 *   3. the employer's favicon
 *   4. the company initial
 */
export default function CompanyLogo({ job, className = 'job-card-company-mark', style }) {
  const sources = useMemo(
    () => companyLogoSources(job),
    [job?.applyLink, job?.sourceUrl, job?.companyLogoUrl, job?.logo, job?.company, job?.companyWebsite, job?.website],
  );
  const [sourceIndex, setSourceIndex] = useState(0);
  // The drawer re-uses this component while switching rows; a failed source
  // from the previous company must not leave the next one on its initial.
  useEffect(() => { setSourceIndex(0); }, [sources]);
  const src = sources[sourceIndex];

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
