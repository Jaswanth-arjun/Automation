/**
 * Admin Dashboard - Job Posting Controller
 */
/**
 * Admin gate — the panel stays blurred until the emailed code is verified.
 * The admin address is never rendered: the popup only ever says "code sent".
 */
function adminGate() {
  const statusEl = document.getElementById('adminGateStatus');
  const sendBtn = document.getElementById('adminOtpSend');
  const otpRow = document.getElementById('adminOtpRow');
  const otpInput = document.getElementById('adminOtpInput');
  const verifyBtn = document.getElementById('adminOtpVerify');

  const setStatus = (message, isError = false) => {
    statusEl.textContent = message || '';
    statusEl.classList.toggle('hidden', !message);
    statusEl.classList.toggle('is-error', Boolean(isError));
  };

  const unlock = () => {
    document.body.classList.remove('admin-locked');
    document.getElementById('adminGate').classList.add('hidden');
  };

  return new Promise((resolve) => {
    // Listeners attach before the session probe, so a click right after load
    // never lands on a dead button.
    let cooldownTimer = null;

    const startCooldown = (seconds) => {
      let left = seconds;
      sendBtn.disabled = true;
      sendBtn.textContent = `Resend in ${left}s`;
      clearInterval(cooldownTimer);
      cooldownTimer = setInterval(() => {
        left -= 1;
        if (left <= 0) {
          clearInterval(cooldownTimer);
          sendBtn.disabled = false;
          sendBtn.textContent = 'Send OTP again';
          return;
        }
        sendBtn.textContent = `Resend in ${left}s`;
      }, 1000);
    };

    sendBtn.addEventListener('click', async () => {
      sendBtn.disabled = true;
      setStatus('Sending the code…');
      try {
        const res = await fetch('/api/admin/otp/request', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Could not send the code.');
        otpRow.classList.remove('hidden');
        setStatus('Code sent to the admin inbox. It expires in 10 minutes.');
        otpInput.focus();
        startCooldown(res.status === 200 ? 20 : 5);
      } catch (err) {
        setStatus(err.message || 'Could not send the code.', true);
        sendBtn.disabled = false;
      }
    });

    otpInput.addEventListener('input', () => {
      otpInput.value = otpInput.value.replace(/\D/g, '').slice(0, 6);
    });

    otpInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        verifyBtn.click();
      }
    });

    verifyBtn.addEventListener('click', async () => {
      const otp = otpInput.value.replace(/\D/g, '');
      if (otp.length !== 6) {
        setStatus('Enter the 6-digit code from the admin inbox.', true);
        return;
      }
      verifyBtn.disabled = true;
      setStatus('Verifying…');
      try {
        const res = await fetch('/api/admin/otp/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ otp }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.error || 'That code is not valid.');
        unlock();
        resolve(true);
      } catch (err) {
        setStatus(err.message || 'That code is not valid.', true);
        otpInput.value = '';
        otpInput.focus();
        verifyBtn.disabled = false;
      }
    });

    fetch('/api/admin/otp/status', { cache: 'no-store' })
      .then((res) => res.json())
      .then((data) => {
        if (data && data.authenticated) {
          unlock();
          resolve(true);
        }
      })
      .catch(() => {
        // An unreachable probe must never open the panel.
      });
  });
}

document.addEventListener('DOMContentLoaded', async () => {
  // Nothing loads until the admin code is verified.
  if (!(await adminGate())) return;

  // ─── Sidebar navigation: one section at a time ───
  const navItems = [...document.querySelectorAll('.admin-nav-item[data-page]')];
  const adminPages = [...document.querySelectorAll('.admin-page[data-page]')];
  const HASH_TO_PAGE = {
    candidatesSection: 'candidates',
    jobAutomationSection: 'job-feed',
    subscriptionsSection: 'subscriptions',
    contactsSection: 'contacts',
    postingsSection: 'postings',
    postJobSection: 'post-job',
  };
  const PAGE_TO_HASH = {
    candidates: 'candidatesSection',
    'job-feed': 'jobAutomationSection',
    subscriptions: 'subscriptionsSection',
    contacts: 'contactsSection',
    postings: 'postingsSection',
    'post-job': 'postJobSection',
  };

  function showAdminPage(name, { updateHash = true } = {}) {
    const target = adminPages.some((page) => page.dataset.page === name) ? name : 'post-job';
    adminPages.forEach((page) => page.classList.toggle('is-active', page.dataset.page === target));
    navItems.forEach((item) => {
      const active = item.dataset.page === target;
      item.classList.toggle('is-active', active);
      if (active) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    });
    if (updateHash) {
      const hash = PAGE_TO_HASH[target] || '';
      if (hash && window.location.hash !== `#${hash}`) {
        try { history.replaceState(null, '', `#${hash}`); } catch { /* hash only */ }
      }
    }
    window.scrollTo(0, 0);
  }

  function pageFromHash() {
    const hash = String(window.location.hash || '').replace(/^#/, '');
    if (!hash) return '';
    const mapped = HASH_TO_PAGE[hash] || hash;
    return adminPages.some((page) => page.dataset.page === mapped) ? mapped : '';
  }

  navItems.forEach((item) => {
    item.addEventListener('click', () => showAdminPage(item.dataset.page || 'post-job'));
  });
  window.addEventListener('hashchange', () => {
    const page = pageFromHash();
    if (page) showAdminPage(page, { updateHash: false });
  });
  showAdminPage(pageFromHash() || 'post-job', { updateHash: false });

  // State
  let mustHaveSkills = [];
  let goodToHaveSkills = [];
  let logoFile = null;
  let importedLogoUrl = '';
  let importedSourceUrl = '';
  let allJobs = [];
  let editingJobId = null;

  // DOM Elements
  const logoUpload = document.getElementById('logoUpload');
  const logoDropZone = document.getElementById('logoDropZone');
  const logoPreview = document.getElementById('logoPreview');
  const logoPlaceholder = document.getElementById('logoPlaceholder');
  const jobRole = document.getElementById('jobRole');
  const jobCompany = document.getElementById('jobCompany');
  const filterExperience = document.getElementById('filterExperience');
  const filterVisibility = document.getElementById('filterVisibility');
  const filterWorkMode = document.getElementById('filterWorkMode');
  const filterType = document.getElementById('filterType');
  const mustHaveTagsContainer = document.getElementById('mustHaveTagsContainer');
  const mustHaveSkillInput = document.getElementById('mustHaveSkillInput');
  const addMustHaveBtn = document.getElementById('addMustHaveBtn');
  const goodToHaveTagsContainer = document.getElementById('goodToHaveTagsContainer');
  const goodToHaveSkillInput = document.getElementById('goodToHaveSkillInput');
  const addGoodToHaveBtn = document.getElementById('addGoodToHaveBtn');
  const applyLink = document.getElementById('applyLink');
  const jobDescription = document.getElementById('jobDescription');
  const descriptionPreview = document.getElementById('descriptionPreview');
  const postJobBtn = document.getElementById('postJobBtn');
  const clearFormBtn = document.getElementById('clearFormBtn');
  const postedJobsList = document.getElementById('postedJobsList');
  const noJobsMsg = document.getElementById('noJobsMsg');
  const jobsCountBadge = document.getElementById('jobsCountBadge');
  const toastNotification = document.getElementById('toastNotification');
  const toastMessage = document.getElementById('toastMessage');
  const importJobUrl = document.getElementById('importJobUrl');
  const importJobBtn = document.getElementById('importJobBtn');
  const importStatus = document.getElementById('importStatus');

  // ─── Import From Job Link ───
  function setImportStatus(message, isError = false) {
    importStatus.textContent = message;
    importStatus.classList.toggle('hidden', !message);
    importStatus.classList.toggle('is-error', Boolean(isError));
  }

  function setSelectValue(select, value) {
    if (!select || !value) return;
    const wanted = String(value).trim();
    const exists = [...select.options].some((opt) => opt.value.toLowerCase() === wanted.toLowerCase());
    if (!exists) {
      const option = document.createElement('option');
      option.value = wanted;
      option.textContent = wanted;
      select.appendChild(option);
    }
    const match = [...select.options].find((opt) => opt.value.toLowerCase() === wanted.toLowerCase());
    if (match) select.value = match.value;
  }

  function applyImportedJob(job, sourceUrl) {
    editingJobId = null;
    updateFormMode();
    jobRole.value = job.title || '';
    jobCompany.value = job.company || '';
    applyLink.value = job.applyLink || sourceUrl || '';
    jobDescription.value = job.description || '';
    renderDescriptionPreview(jobDescription.value);

    setSelectValue(filterWorkMode, job.location || 'Remote');
    setSelectValue(filterType, job.type || 'Full Time');
    setSelectValue(filterExperience, job.category || 'Freshers');
    setSelectValue(filterVisibility, job.category === 'Remote' ? 'Remote' : 'Confidential');

    mustHaveSkills = [...(job.requiredSkills || [])];
    goodToHaveSkills = [...(job.preferredSkills || [])];
    renderSkillTags(mustHaveTagsContainer, mustHaveSkills, 'must');
    renderSkillTags(goodToHaveTagsContainer, goodToHaveSkills, 'good');

    importedLogoUrl = job.companyLogoUrl || '';
    importedSourceUrl = job.sourceUrl || sourceUrl || '';
    logoFile = null;
    if (importedLogoUrl) {
      logoPreview.src = importedLogoUrl;
      logoPreview.classList.remove('hidden');
      logoPlaceholder.classList.add('hidden');
    } else {
      logoPreview.src = '';
      logoPreview.classList.add('hidden');
      logoPlaceholder.classList.remove('hidden');
    }
  }

  async function handleImportJob() {
    const url = importJobUrl.value.trim();
    if (!url) {
      setImportStatus('Paste the public job link first.', true);
      return;
    }

    const originalLabel = importJobBtn.innerHTML;
    importJobBtn.disabled = true;
    importJobBtn.innerHTML = '<span class="btn-icon">⏳</span> Reading link...';
    setImportStatus('Reading the posting — this can take up to 30 seconds on JavaScript careers sites.');

    try {
      const res = await fetch('/api/jobs/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.job) {
        throw new Error(data.error || `That job link could not be read (${res.status}).`);
      }

      applyImportedJob(data.job, data.sourceUrl || url);
      let host = '';
      try { host = new URL(data.sourceUrl || url).hostname.replace(/^www\./, ''); } catch (err) { host = ''; }
      setImportStatus(`✓ Details imported from ${host || 'the link'} — review the fields below, then post the job.`);
      showToast('Job details imported from the link.');
    } catch (err) {
      setImportStatus(err.message || 'That job link could not be read.', true);
      showToast(err.message || 'That job link could not be read.', true);
    } finally {
      importJobBtn.disabled = false;
      importJobBtn.innerHTML = originalLabel;
    }
  }

  importJobBtn.addEventListener('click', handleImportJob);
  importJobUrl.addEventListener('keypress', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleImportJob();
    }
  });

  // ─── Logo Upload ───
  logoDropZone.addEventListener('click', () => logoUpload.click());

  logoDropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    logoDropZone.classList.add('dragging');
  });
  logoDropZone.addEventListener('dragleave', () => {
    logoDropZone.classList.remove('dragging');
  });
  logoDropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    logoDropZone.classList.remove('dragging');
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      handleLogoFile(e.dataTransfer.files[0]);
    }
  });

  logoUpload.addEventListener('change', () => {
    if (logoUpload.files && logoUpload.files[0]) {
      handleLogoFile(logoUpload.files[0]);
    }
  });

  function handleLogoFile(file) {
    if (!file.type.startsWith('image/')) {
      showToast('Please upload an image file.', true);
      return;
    }
    logoFile = file;
    const reader = new FileReader();
    reader.onload = (e) => {
      logoPreview.src = e.target.result;
      logoPreview.classList.remove('hidden');
      logoPlaceholder.classList.add('hidden');
    };
    reader.readAsDataURL(file);
  }

  // ─── Skills Tag Manager ───
  function renderSkillTags(container, skills, type) {
    container.innerHTML = '';
    skills.forEach((skill, idx) => {
      const chip = document.createElement('div');
      chip.className = 'tag-chip';
      chip.innerHTML = `
        <span>${escapeHtml(skill)}</span>
        <span class="tag-remove" data-idx="${idx}" data-type="${type}">&times;</span>
      `;
      container.appendChild(chip);
    });

    container.querySelectorAll('.tag-remove').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        const idx = parseInt(e.target.dataset.idx, 10);
        const t = e.target.dataset.type;
        if (t === 'must') {
          mustHaveSkills.splice(idx, 1);
          renderSkillTags(mustHaveTagsContainer, mustHaveSkills, 'must');
        } else {
          goodToHaveSkills.splice(idx, 1);
          renderSkillTags(goodToHaveTagsContainer, goodToHaveSkills, 'good');
        }
      });
    });
  }

  function addSkillFromInput(input, skills, container, type) {
    const raw = input.value.trim();
    if (!raw) return;
    // Support comma-separated input
    const parts = raw.split(',').map(s => s.trim()).filter(Boolean);
    parts.forEach(s => {
      if (!skills.includes(s)) skills.push(s);
    });
    input.value = '';
    renderSkillTags(container, skills, type);
  }

  addMustHaveBtn.addEventListener('click', () =>
    addSkillFromInput(mustHaveSkillInput, mustHaveSkills, mustHaveTagsContainer, 'must')
  );
  mustHaveSkillInput.addEventListener('keypress', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addSkillFromInput(mustHaveSkillInput, mustHaveSkills, mustHaveTagsContainer, 'must');
    }
  });

  addGoodToHaveBtn.addEventListener('click', () =>
    addSkillFromInput(goodToHaveSkillInput, goodToHaveSkills, goodToHaveTagsContainer, 'good')
  );
  goodToHaveSkillInput.addEventListener('keypress', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addSkillFromInput(goodToHaveSkillInput, goodToHaveSkills, goodToHaveTagsContainer, 'good');
    }
  });

  // ─── Live Description Preview ───
  jobDescription.addEventListener('input', () => {
    renderDescriptionPreview(jobDescription.value);
  });

  function renderDescriptionPreview(text) {
    if (!text || !text.trim()) {
      descriptionPreview.innerHTML = '<p class="preview-placeholder">Start typing in the description field to see a live preview...</p>';
      return;
    }

    const lines = text.split('\n');
    let html = '';
    let inHashtags = false;
    let hashtagBuf = [];

    // Known heading patterns
    const headingPatterns = [
      /^(must have skills|good to have skills|required skills|preferred skills|key responsibilities|about the opportunity|about the company|who can apply|what you will learn|ideal candidate profile|why join|application deadline|similar jobs|about us|our key services|company industry|headquarters|about|company|job type|work mode|location|internship duration|stipend|application deadline|founded in)/i,
    ];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();

      if (!line) {
        if (inHashtags && hashtagBuf.length) {
          html += '<div class="desc-hashtags">' + hashtagBuf.join('') + '</div>';
          hashtagBuf = [];
          inHashtags = false;
        }
        continue;
      }

      // Markdown-style heading (imported postings use "## Section")
      if (/^#{1,6}\s+/.test(line)) {
        const title = line.replace(/^#{1,6}\s+/, '').trim();
        if (title) html += `<h3>${escapeHtml(title)}</h3>`;
        continue;
      }

      // Hashtag line (e.g. #BackendDeveloper #Python)
      if (/^#\w/.test(line)) {
        inHashtags = true;
        const tags = line.match(/#\w[\w]*/g) || [];
        tags.forEach(t => {
          hashtagBuf.push(`<span class="desc-hashtag">${escapeHtml(t)}</span>`);
        });
        continue;
      }

      if (inHashtags && hashtagBuf.length) {
        html += '<div class="desc-hashtags">' + hashtagBuf.join('') + '</div>';
        hashtagBuf = [];
        inHashtags = false;
      }

      // First non-empty line = title header
      if (i === 0 || (i <= 2 && line.includes('|'))) {
        html += `<div class="desc-header-line">${escapeHtml(line)}</div>`;
        continue;
      }

      // Bullet points
      if (/^[•\-\*]\s/.test(line)) {
        html += `<div class="desc-bullet">${escapeHtml(line.replace(/^[•\-\*]\s*/, ''))}</div>`;
        continue;
      }

      // Check for heading patterns (lines ending with colon or matching known headings)
      const cleanLine = line.replace(/:?\s*$/, '');
      const isHeading = headingPatterns.some(p => p.test(cleanLine)) && line.length < 80;
      const endsWithColon = line.endsWith(':') && line.length < 80;

      if (isHeading || endsWithColon) {
        html += `<h3>${escapeHtml(line.replace(/:?\s*$/, ''))}</h3>`;
        continue;
      }

      // Meta-style lines (e.g. "Company: Crossing Infotech")
      const metaMatch = line.match(/^([A-Za-z\s\/]+):\s*(.+)$/);
      if (metaMatch && metaMatch[1].length < 30) {
        html += `<div class="desc-paragraph"><strong>${escapeHtml(metaMatch[1])}:</strong> ${escapeHtml(metaMatch[2])}</div>`;
        continue;
      }

      // Regular paragraph
      html += `<div class="desc-paragraph">${escapeHtml(line)}</div>`;
    }

    if (hashtagBuf.length) {
      html += '<div class="desc-hashtags">' + hashtagBuf.join('') + '</div>';
    }

    descriptionPreview.innerHTML = html;
  }

  function updateFormMode() {
    postJobBtn.textContent = editingJobId ? 'Save changes' : 'Publish job';
    clearFormBtn.textContent = editingJobId ? 'Cancel edit' : 'Clear form';
  }

  // ─── Post Job ───
  postJobBtn.addEventListener('click', async () => {
    const role = jobRole.value.trim();
    const company = jobCompany.value.trim();
    const applyUrl = applyLink.value.trim();
    const description = jobDescription.value.trim();

    if (!role || !company || !applyUrl || !description) {
      showToast('Please fill in all required fields (Role, Company, Apply Link, Description).', true);
      return;
    }

    const editingId = editingJobId;
    postJobBtn.disabled = true;
    postJobBtn.textContent = editingId ? 'Saving...' : 'Posting...';

    try {
      // Upload logo first if present
      let logoPath = '';
      if (logoFile) {
        const formData = new FormData();
        formData.append('logo', logoFile);
        const logoRes = await fetch('/api/jobs/upload-logo', { method: 'POST', body: formData });
        const logoJson = await logoRes.json();
        if (logoRes.ok && logoJson.path) {
          logoPath = logoJson.path;
        }
      }

      const jobPayload = {
        logo: logoPath || importedLogoUrl,
        role,
        company,
        filters: {
          experience: filterExperience.value,
          visibility: filterVisibility.value,
          workMode: filterWorkMode.value,
          type: filterType.value,
        },
        mustHaveSkills,
        goodToHaveSkills,
        applyLink: applyUrl,
        description,
        ...(importedSourceUrl ? { sourceUrl: importedSourceUrl } : {}),
      };

      const res = await fetch(editingId ? `/api/jobs/${encodeURIComponent(editingId)}` : '/api/jobs', {
        method: editingId ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(jobPayload),
      });

      const json = await res.json();

      if (res.ok) {
        showToast(editingId
          ? 'Job updated successfully.'
          : json.existing
            ? 'ℹ️ This job is already posted — no duplicate created.'
            : '🎉 Job posted successfully!');
        clearForm();
        fetchJobs();
      } else {
        showToast(json.error || 'Failed to post job.', true);
      }
    } catch (err) {
      showToast('Network error: ' + err.message, true);
    } finally {
      postJobBtn.disabled = false;
      updateFormMode();
    }
  });

  // ─── Clear Form ───
  clearFormBtn.addEventListener('click', clearForm);

  function clearForm() {
    editingJobId = null;
    jobRole.value = '';
    jobCompany.value = '';
    applyLink.value = '';
    jobDescription.value = '';
    filterExperience.selectedIndex = 0;
    filterVisibility.selectedIndex = 0;
    filterWorkMode.selectedIndex = 2; // Remote
    filterType.selectedIndex = 3; // Full time
    mustHaveSkills = [];
    goodToHaveSkills = [];
    logoFile = null;
    importedLogoUrl = '';
    importedSourceUrl = '';
    importJobUrl.value = '';
    setImportStatus('');
    logoPreview.src = '';
    logoPreview.classList.add('hidden');
    logoPlaceholder.classList.remove('hidden');
    renderSkillTags(mustHaveTagsContainer, mustHaveSkills, 'must');
    renderSkillTags(goodToHaveTagsContainer, goodToHaveSkills, 'good');
    renderDescriptionPreview('');
    updateFormMode();
  }

  function editJob(job) {
    clearForm();
    editingJobId = String(job.id);

    jobRole.value = job.role || '';
    jobCompany.value = job.company || '';
    applyLink.value = job.applyLink || '';
    jobDescription.value = job.description || '';

    const filters = job.filters || {};
    setSelectValue(filterExperience, filters.experience || filters.category || 'Freshers');
    setSelectValue(filterVisibility, filters.visibility || 'Confidential');
    setSelectValue(filterWorkMode, filters.workMode || filters.location || 'Remote');
    setSelectValue(filterType, filters.type || 'Full Time');

    mustHaveSkills = Array.isArray(job.mustHaveSkills) ? [...job.mustHaveSkills] : [];
    goodToHaveSkills = Array.isArray(job.goodToHaveSkills) ? [...job.goodToHaveSkills] : [];
    renderSkillTags(mustHaveTagsContainer, mustHaveSkills, 'must');
    renderSkillTags(goodToHaveTagsContainer, goodToHaveSkills, 'good');
    renderDescriptionPreview(jobDescription.value);

    importedLogoUrl = job.logo || '';
    importedSourceUrl = job.sourceUrl || '';
    if (importedLogoUrl) {
      logoPreview.src = importedLogoUrl;
      logoPreview.classList.remove('hidden');
      logoPlaceholder.classList.add('hidden');
    }

    updateFormMode();
    // Editing starts on the Post a job page.
    showAdminPage('post-job');
    document.querySelector('.post-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
    jobRole.focus({ preventScroll: true });
  }

  // ─── Fetch & Render Posted Jobs ───
  async function fetchJobs() {
    try {
      const res = await fetch('/api/jobs');
      const json = await res.json();
      if (Array.isArray(json)) {
        allJobs = json;
        renderPostedJobs();
      }
    } catch (err) {
      console.warn('Failed to fetch jobs:', err.message);
    }
  }

  function renderPostedJobs() {
    jobsCountBadge.textContent = allJobs.length;

    if (allJobs.length === 0) {
      postedJobsList.innerHTML = `
        <div class="empty-state">
          <span class="empty-icon">📭</span>
          <p>No jobs posted yet. Create your first job posting!</p>
        </div>
      `;
      return;
    }

    postedJobsList.innerHTML = '';
    // Newest posted job first; older jobs go down the grid.
    const sortedJobs = [...allJobs].sort((a, b) => {
      const ta = new Date(a.postedAt || a.createdAt || 0).getTime() || 0;
      const tb = new Date(b.postedAt || b.createdAt || 0).getTime() || 0;
      return tb - ta;
    });
    sortedJobs.forEach((job) => {
      const item = document.createElement('div');
      item.className = 'posted-job-item';

      const logoHtml = job.logo
        ? `<img src="${escapeHtml(job.logo)}" alt="Logo" class="pj-logo" />`
        : `<div class="pj-logo-placeholder">🏢</div>`;

      const filters = job.filters || {};
      const filterTags = Object.values(filters)
        .filter((value) => typeof value === 'string' && value.trim())
        .map(f => `<span class="pj-filter-tag">${escapeHtml(f)}</span>`)
        .join('');

      const posted = job.postedAt ? new Date(job.postedAt).toLocaleDateString('en-IN', {
        day: 'numeric', month: 'short', year: 'numeric'
      }) : '';

      item.innerHTML = `
        <div class="pj-top">
          ${logoHtml}
          <div class="pj-actions">
            <button class="pj-edit" data-id="${escapeHtml(job.id)}" title="Edit this job" aria-label="Edit this job">✏️</button>
            <button class="pj-delete" data-id="${escapeHtml(job.id)}" title="Delete this job" aria-label="Delete this job">🗑️</button>
          </div>
        </div>
        <div class="pj-info">
          <div class="pj-role">${escapeHtml(job.role || '')}</div>
          <div class="pj-company">${escapeHtml(job.company || '')}</div>
          <div class="pj-filters">${filterTags}</div>
          <div class="pj-date">Posted: ${posted}</div>
        </div>
      `;

      postedJobsList.appendChild(item);
    });

    postedJobsList.querySelectorAll('.pj-edit').forEach((btn) => {
      btn.addEventListener('click', (event) => {
        const job = allJobs.find((item) => String(item.id) === event.currentTarget.dataset.id);
        if (job) editJob(job);
      });
    });

    // Delete handlers
    postedJobsList.querySelectorAll('.pj-delete').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        const id = e.currentTarget.dataset.id;
        if (!confirm('Are you sure you want to delete this job posting?')) return;

        try {
          const res = await fetch(`/api/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' });
          // 404 means the posting is already gone server-side (e.g. a stale
          // cached entry) — still clean it up locally so the card disappears.
          if (res.ok || res.status === 404) {
            try {
              const saved = JSON.parse(localStorage.getItem('hamzooh_admin_jobs') || '[]');
              const updated = saved.filter((j) => String(j.id) !== String(id));
              localStorage.setItem('hamzooh_admin_jobs', JSON.stringify(updated));
              window.dispatchEvent(new Event('admin_jobs_updated'));
            } catch {}
            showToast(res.ok ? 'Job deleted.' : 'Job was already removed.');
            fetchJobs();
          } else {
            const json = await res.json();
            showToast(json.error || 'Failed to delete.', true);
          }
        } catch (err) {
          showToast('Error: ' + err.message, true);
        }
      });
    });
  }

  // ─── Employee contacts (admin only) ───
  const contactName = document.getElementById('contactName');
  const contactCompany = document.getElementById('contactCompany');
  const contactRole = document.getElementById('contactRole');
  const contactEmail = document.getElementById('contactEmail');
  const addContactBtn = document.getElementById('addContactBtn');
  const uploadCompany = document.getElementById('uploadCompany');
  const uploadContactsInput = document.getElementById('uploadContactsInput');
  const contactsList = document.getElementById('contactsList');
  const contactsCountBadge = document.getElementById('contactsCountBadge');
  const contactsStatus = document.getElementById('contactsStatus');

  function setContactsStatus(message, isError = false) {
    contactsStatus.textContent = message;
    contactsStatus.classList.toggle('hidden', !message);
    contactsStatus.classList.toggle('is-error', Boolean(isError));
  }

  const contactsSearch = document.getElementById('contactsSearch');
  const CONTACT_RENDER_LIMIT = 150;
  let contactRenderLimit = CONTACT_RENDER_LIMIT;
  let allContacts = [];

  // Newest first: the highest serial number is the most recently stored email
  // (manual add, uploaded list, or Application Hunter discovery), so the admin
  // always sees fresh IDs at the top of the directory.
  function byNewestContact(a, b) {
    const as = Number(a?.sno) || 0;
    const bs = Number(b?.sno) || 0;
    if (as !== bs) return bs - as;
    return new Date(b?.createdAt || 0) - new Date(a?.createdAt || 0);
  }

  function renderContacts(contacts) {
    allContacts = [...contacts].sort(byNewestContact);
    const query = contactsSearch.value.trim().toLowerCase();
    const filtered = query
      ? allContacts.filter((contact) => [contact.name, contact.company, contact.role, contact.email,
        String(contact.sno || ''), ...(Array.isArray(contact.companies) ? contact.companies : [])]
        .filter(Boolean).join(' ').toLowerCase().includes(query))
      : allContacts;
    const visible = filtered.slice(0, contactRenderLimit);

    contactsCountBadge.textContent = query
      ? `${filtered.length} of ${allContacts.length} contacts`
      : `${allContacts.length} contact${allContacts.length === 1 ? '' : 's'}`;

    if (!filtered.length) {
      contactsList.innerHTML = allContacts.length
        ? '<div class="empty-state"><span class="empty-icon">🔍</span><p>No contact matches that search.</p></div>'
        : '<div class="empty-state"><span class="empty-icon">📫</span><p>No employee contacts saved yet.</p></div>';
      return;
    }

    contactsList.innerHTML = visible.map((contact) => `
      <div class="contact-item">
        <div class="contact-info">
          <strong>${contact.sno ? `<span class="contact-sno" title="Employee serial number">#${escapeHtml(String(contact.sno))}</span> ` : ''}${escapeHtml(contact.name || '')}</strong>
          <div class="contact-meta">${escapeHtml([contact.role, contact.company, contact.email].filter(Boolean).join(' · '))}</div>
          ${contact.details ? `<div class="contact-details">${escapeHtml(contact.details)}</div>` : ''}
        </div>
        <button class="contact-delete" data-id="${escapeHtml(contact.id)}" title="Remove contact">🗑️</button>
      </div>
    `).join('') + (filtered.length > visible.length
      ? `<button type="button" class="contacts-more contacts-more-btn">Showing ${visible.length} of ${filtered.length} contacts — show next ${Math.min(CONTACT_RENDER_LIMIT, filtered.length - visible.length)}</button>`
      : '');

    const showMoreBtn = contactsList.querySelector('.contacts-more-btn');
    if (showMoreBtn) {
      showMoreBtn.addEventListener('click', () => {
        contactRenderLimit += CONTACT_RENDER_LIMIT;
        renderContacts(allContacts);
      });
    }

    contactsList.querySelectorAll('.contact-delete').forEach((btn) => {
      btn.addEventListener('click', async (event) => {
        const id = event.currentTarget.dataset.id;
        if (!confirm('Remove this employee contact?')) return;
        try {
          await fetch(`/api/employees/${encodeURIComponent(id)}`, { method: 'DELETE' });
          await loadContacts();
          showToast('Contact removed.');
        } catch (err) {
          showToast('Could not remove that contact.', true);
        }
      });
    });
  }

  async function loadContacts() {
    try {
      const res = await fetch('/api/employees');
      const rows = await res.json();
      contactRenderLimit = CONTACT_RENDER_LIMIT;
      renderContacts(Array.isArray(rows) ? rows : []);
    } catch (err) {
      console.warn('Failed to load employee contacts:', err.message);
    }
  }

  async function handleAddContact() {
    const payload = {
      name: contactName.value.trim(),
      company: contactCompany.value.trim(),
      role: contactRole.value.trim(),
      email: contactEmail.value.trim(),
    };

    if (!payload.name || !payload.company || !payload.email) {
      setContactsStatus('Name, company and email are required. Role is optional.', true);
      return;
    }

    addContactBtn.disabled = true;
    setContactsStatus('');
    try {
      const res = await fetch('/api/employees', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not save that contact.');

      contactName.value = '';
      contactRole.value = '';
      contactEmail.value = '';
      setContactsStatus(`✓ ${data.employee?.name || payload.name} saved for ${payload.company}. Candidates applying to ${payload.company} will see this contact.`);
      await loadContacts();
    } catch (err) {
      setContactsStatus(err.message, true);
    } finally {
      addContactBtn.disabled = false;
    }
  }

  async function handleContactsUpload(file) {
    if (!file) return;
    const body = new FormData();
    body.append('file', file);
    if (uploadCompany.value.trim()) body.append('company', uploadCompany.value.trim());

    setContactsStatus('Reading the file...');
    try {
      const res = await fetch('/api/employees/upload-pdf', { method: 'POST', body });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not read that file.');
      setContactsStatus(`✓ Saved ${data.saved || 0} contact${data.saved === 1 ? '' : 's'} from ${file.name}.`);
      await loadContacts();
    } catch (err) {
      setContactsStatus(err.message, true);
    }
  }

  contactsSearch.addEventListener('input', () => {
    contactRenderLimit = CONTACT_RENDER_LIMIT;
    renderContacts(allContacts);
  });

  addContactBtn.addEventListener('click', handleAddContact);
  [contactName, contactCompany, contactRole, contactEmail].forEach((input) => {
    input.addEventListener('keypress', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        handleAddContact();
      }
    });
  });

  uploadContactsInput.addEventListener('change', () => {
    const file = uploadContactsInput.files?.[0];
    uploadContactsInput.value = '';
    handleContactsUpload(file);
  });

  loadContacts();

  // ─── Candidates database + batch mailer ───
  const candidatesBody = document.getElementById('candidatesBody');
  const candidatesTableWrap = document.getElementById('candidatesTableWrap');
  const candidatesEmpty = document.getElementById('candidatesEmpty');
  const candidatesCountBadge = document.getElementById('candidatesCountBadge');
  const candidatesFilters = document.getElementById('candidatesFilters');
  const candidatesSearch = document.getElementById('candidatesSearch');
  const candidatesRefreshBtn = document.getElementById('candidatesRefreshBtn');
  const batchMailToggle = document.getElementById('batchMailToggle');
  const batchMailForm = document.getElementById('batchMailForm');
  const batchMailTarget = document.getElementById('batchMailTarget');
  const batchMailSubject = document.getElementById('batchMailSubject');
  const batchMailBody = document.getElementById('batchMailBody');
  const batchMailSend = document.getElementById('batchMailSend');
  const batchMailCancel = document.getElementById('batchMailCancel');
  const batchMailStatus = document.getElementById('batchMailStatus');
  const batchMailSummary = document.getElementById('batchMailSummary');

  const BATCH_MAIL_DEFAULT = `Hi {{name}},\n\nWe have an exciting opportunity for the {{batch}} batch and thought of you.\n\nRole: \nLocation: \nApply here: [Insert Job Link]\nApplication deadline: [Insert Deadline]\n\nGood luck,\nHamzooh Careers`;

  let candidatesData = { candidates: [], totalCandidates: 0, batchCounts: {} };
  let candidateBatch = 'ALL';

  function initialsOf(candidate) {
    const source = String(candidate.fullName || '').trim() || String(candidate.email || '').split('@')[0] || 'C';
    return source.split(/[\s._-]+/).filter(Boolean).slice(0, 2).map((part) => part.charAt(0).toUpperCase()).join('') || 'C';
  }

  function formatCandidateDate(iso) {
    if (!iso) return '—';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '—';
    return date.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
  }

  function batchLabel(batch) {
    return batch && batch !== 'Unassigned' ? `${batch} batch` : 'Batch not set';
  }

  function filteredCandidates() {
    const query = candidatesSearch.value.trim().toLowerCase();
    return candidatesData.candidates.filter((candidate) => {
      if (candidateBatch !== 'ALL' && (candidate.batch || 'Unassigned') !== candidateBatch) return false;
      if (!query) return true;
      return [candidate.fullName, candidate.email, candidate.phone, candidate.institution, ...(candidate.skills || [])]
        .filter(Boolean).join(' ').toLowerCase().includes(query);
    });
  }

  function renderCandidateFilters() {
    const counts = candidatesData.batchCounts || {};
    const keys = Object.keys(counts).sort((a, b) => {
      const yearA = /^20\d{2}$/.test(a) ? Number(a) : 0;
      const yearB = /^20\d{2}$/.test(b) ? Number(b) : 0;
      return yearB - yearA || a.localeCompare(b);
    });
    const chips = [`<button type="button" class="candidate-chip ${candidateBatch === 'ALL' ? 'is-active' : ''}" data-batch="ALL">All batches <span>${candidatesData.totalCandidates}</span></button>`];
    keys.forEach((key) => {
      chips.push(`<button type="button" class="candidate-chip ${candidateBatch === key ? 'is-active' : ''}" data-batch="${escapeHtml(key)}">${escapeHtml(key)} <span>${counts[key]}</span></button>`);
    });
    candidatesFilters.innerHTML = chips.join('');
    candidatesFilters.querySelectorAll('.candidate-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        candidateBatch = chip.dataset.batch || 'ALL';
        renderCandidateFilters();
        renderCandidates();
      });
    });
  }

  function renderCandidates() {
    const rows = filteredCandidates();
    const total = candidatesData.totalCandidates;
    candidatesCountBadge.textContent = `${total} candidate${total === 1 ? '' : 's'}`;
    candidatesEmpty.classList.toggle('hidden', rows.length > 0);
    candidatesTableWrap.classList.toggle('hidden', rows.length === 0);

    if (!rows.length) {
      candidatesEmpty.querySelector('p').textContent = total
        ? 'No candidate matches this filter. Try another batch or clear the search.'
        : 'No candidates yet. Students appear here as soon as they sign in or save their profile.';
      candidatesBody.innerHTML = '';
      return;
    }

    candidatesBody.innerHTML = rows.map((candidate) => {
      const skills = Array.isArray(candidate.skills) ? candidate.skills : [];
      const skillChips = skills.length
        ? `<div class="candidate-skills">${skills.slice(0, 3).map((skill) => `<span>${escapeHtml(skill)}</span>`).join('')}${skills.length > 3 ? `<em>+${skills.length - 3}</em>` : ''}</div>`
        : '<span class="candidate-muted">—</span>';
      return `
        <tr>
          <td>
            <div class="candidate-person">
              <span class="candidate-avatar">${escapeHtml(initialsOf(candidate))}</span>
              <div>
                <strong>${escapeHtml(candidate.fullName || 'Unnamed student')}</strong>
                <small>${escapeHtml(candidate.institution || 'Institution not set')}</small>
              </div>
            </div>
          </td>
          <td><a class="candidate-email" href="mailto:${escapeHtml(candidate.email)}">${escapeHtml(candidate.email)}</a></td>
          <td class="hide-sm candidate-muted">${escapeHtml(candidate.phone || '—')}</td>
          <td><span class="candidate-badge ${candidate.batch ? '' : 'is-empty'}">${escapeHtml(candidate.batch || 'Not set')}</span></td>
          <td class="hide-sm">${skillChips}</td>
          <td class="hide-sm candidate-muted">${escapeHtml(formatCandidateDate(candidate.registeredAt))}</td>
          <td class="candidate-actions">
            <button type="button" class="candidate-delete" data-email="${escapeHtml(candidate.email)}" title="Delete this user from the database">Delete</button>
          </td>
        </tr>
      `;
    }).join('');
  }

  candidatesBody.addEventListener('click', async (event) => {
    const button = event.target.closest('.candidate-delete');
    if (!button) return;
    const email = button.dataset.email || '';
    if (!email) return;
    const ok = confirm(`Delete ${email} from the database?\n\nThis removes the sign-in account, saved profile, sessions, campaigns and Gmail connection for this user.`);
    if (!ok) return;
    button.disabled = true;
    button.textContent = 'Deleting…';
    try {
      const res = await fetch(`/api/candidates/${encodeURIComponent(email)}`, { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not delete this user.');
      showToast(`${email} deleted.`);
      await loadCandidates();
    } catch (err) {
      button.disabled = false;
      button.textContent = 'Delete';
      showToast(err.message || 'Could not delete this user.', true);
    }
  });

  async function loadCandidates() {
    candidatesRefreshBtn.disabled = true;
    candidatesRefreshBtn.textContent = 'Refreshing…';
    try {
      const res = await fetch('/api/candidates');
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not load candidates.');
      candidatesData = {
        candidates: Array.isArray(data.candidates) ? data.candidates : [],
        totalCandidates: Number(data.totalCandidates) || 0,
        batchCounts: data.batchCounts || {},
      };
    } catch (err) {
      candidatesData = { candidates: [], totalCandidates: 0, batchCounts: {} };
      showToast(err.message || 'Could not load candidates.', true);
    } finally {
      candidatesRefreshBtn.disabled = false;
      candidatesRefreshBtn.textContent = 'Refresh';
      renderCandidateFilters();
      renderCandidates();
      renderBatchMailTargets();
    }
  }

  function setBatchMailStatus(message, isError = false) {
    batchMailStatus.textContent = message;
    batchMailStatus.classList.toggle('hidden', !message);
    batchMailStatus.classList.toggle('is-error', Boolean(isError));
  }

  function currentTargetCount() {
    if (batchMailTarget.value === 'ALL') return candidatesData.totalCandidates;
    return candidatesData.batchCounts?.[batchMailTarget.value] || 0;
  }

  function renderBatchMailTargets() {
    const counts = candidatesData.batchCounts || {};
    const keys = Object.keys(counts).sort((a, b) => b.localeCompare(a));
    const options = [`<option value="ALL">All batches (${candidatesData.totalCandidates} recipients)</option>`];
    keys.forEach((key) => {
      options.push(`<option value="${escapeHtml(key)}">${escapeHtml(key)} (${counts[key]} recipient${counts[key] === 1 ? '' : 's'})</option>`);
    });
    batchMailTarget.innerHTML = options.join('');
    if (candidateBatch !== 'ALL' && keys.includes(candidateBatch)) batchMailTarget.value = candidateBatch;
    updateBatchMailCount();
  }

  function updateBatchMailCount() {
    const count = currentTargetCount();
    batchMailSend.textContent = `Send to ${count} candidate${count === 1 ? '' : 's'}`;
    batchMailSend.disabled = count === 0;
    const target = batchMailTarget.value;
    batchMailSummary.textContent = target === 'ALL'
      ? 'Pick a cohort and send one update to everyone in it.'
      : `Sending to the ${batchLabel(target)}. Each student gets a private copy.`;
  }

  function bodyToHtml(text) {
    return String(text || '')
      .replace(/\r\n/g, '\n')
      .split(/\n{2,}/)
      .map((block) => `<p style="margin:0 0 14px;">${escapeHtml(block).replace(/\n/g, '<br />')}</p>`)
      .join('');
  }

  async function sendBatchMail() {
    const target = batchMailTarget.value;
    const subject = batchMailSubject.value.trim();
    const body = batchMailBody.value.trim();
    const count = currentTargetCount();

    if (!subject || !body) {
      setBatchMailStatus('Add a subject and a message before sending.', true);
      return;
    }
    const ok = confirm(`Send this email to ${count} candidate${count === 1 ? '' : 's'} in ${target === 'ALL' ? 'all batches' : `the ${batchLabel(target)}`}?`);
    if (!ok) return;

    batchMailSend.disabled = true;
    setBatchMailStatus(`Sending to ${count} candidate${count === 1 ? '' : 's'}…`);
    try {
      const res = await fetch('/api/admin/broadcast-batch-mail', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetBatch: target, subject, htmlBody: bodyToHtml(body), plainText: body, previewMode: false }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not send this broadcast.');
      setBatchMailStatus(`✓ Sent to ${data.sentCount || 0} candidate${data.sentCount === 1 ? '' : 's'}${data.failedCount ? ` · ${data.failedCount} failed` : ''}.`);
      showToast(`Broadcast sent to ${data.sentCount || 0} candidate${data.sentCount === 1 ? '' : 's'}.`);
      batchMailForm.classList.add('hidden');
      batchMailToggle.classList.remove('hidden');
      batchMailSubject.value = '';
      batchMailBody.value = BATCH_MAIL_DEFAULT;
    } catch (err) {
      setBatchMailStatus(err.message, true);
    } finally {
      updateBatchMailCount();
    }
  }

  candidatesSearch.addEventListener('input', renderCandidates);
  candidatesRefreshBtn.addEventListener('click', loadCandidates);

  batchMailToggle.addEventListener('click', () => {
    batchMailForm.classList.remove('hidden');
    batchMailToggle.classList.add('hidden');
    if (!batchMailBody.value.trim()) batchMailBody.value = BATCH_MAIL_DEFAULT;
    updateBatchMailCount();
    batchMailSubject.focus();
  });

  batchMailCancel.addEventListener('click', () => {
    batchMailForm.classList.add('hidden');
    batchMailToggle.classList.remove('hidden');
    setBatchMailStatus('');
  });

  batchMailTarget.addEventListener('change', updateBatchMailCount);
  batchMailSend.addEventListener('click', sendBatchMail);

  loadCandidates();

  // ─── Subscriptions, premium switch & analytics ───
  const premiumStatePill = document.getElementById('premiumStatePill');
  const premiumToggle = document.getElementById('premiumToggle');
  const premiumToggleLabel = document.getElementById('premiumToggleLabel');
  const premiumSwitchHint = document.getElementById('premiumSwitchHint');
  const subsRefreshBtn = document.getElementById('subsRefreshBtn');
  const subsStats = document.getElementById('subsStats');
  const subsRevenue = document.getElementById('subsRevenue');
  const subsSettingsSave = document.getElementById('subsSettingsSave');
  const subsSweepBtn = document.getElementById('subsSweepBtn');
  const subsSettingsMeta = document.getElementById('subsSettingsMeta');
  const subsSettingsStatus = document.getElementById('subsSettingsStatus');
  const subsUserSearch = document.getElementById('subsUserSearch');
  const subsUserFilter = document.getElementById('subsUserFilter');
  const subsUserSort = document.getElementById('subsUserSort');
  const subsUsersBody = document.getElementById('subsUsersBody');
  const subsUsersEmpty = document.getElementById('subsUsersEmpty');
  const subsUserCount = document.getElementById('subsUserCount');
  const subsPager = document.getElementById('subsPager');
  const subsCsvBtn = document.getElementById('subsCsvBtn');
  const subsTxStatus = document.getElementById('subsTxStatus');
  const subsTxSearch = document.getElementById('subsTxSearch');
  const subsTxBody = document.getElementById('subsTxBody');
  const subsTxEmpty = document.getElementById('subsTxEmpty');
  const subsTxCount = document.getElementById('subsTxCount');
  const grantModal = document.getElementById('grantModal');
  const grantUserLine = document.getElementById('grantUserLine');
  const grantReason = document.getElementById('grantReason');
  const grantDays = document.getElementById('grantDays');
  const grantStatus = document.getElementById('grantStatus');
  const grantSubmit = document.getElementById('grantSubmit');
  const grantClose = document.getElementById('grantClose');
  const grantCancel = document.getElementById('grantCancel');
  const revokeModal = document.getElementById('revokeModal');
  const revokeUserLine = document.getElementById('revokeUserLine');
  const revokeReason = document.getElementById('revokeReason');
  const revokeStatus = document.getElementById('revokeStatus');
  const revokeSubmit = document.getElementById('revokeSubmit');
  const revokeClose = document.getElementById('revokeClose');
  const revokeCancel = document.getElementById('revokeCancel');
  const userModal = document.getElementById('userModal');
  const userModalTitle = document.getElementById('userModalTitle');
  const userModalBody = document.getElementById('userModalBody');
  const userModalClose = document.getElementById('userModalClose');

  const subsInputs = {
    priceMonthly: document.getElementById('priceMonthly'),
    priceYearly: document.getElementById('priceYearly'),
    freeContacts: document.getElementById('freeContacts'),
    freeResume: document.getElementById('freeResume'),
    freeAi: document.getElementById('freeAi'),
    freeLiCampaigns: document.getElementById('freeLiCampaigns'),
    freeLiRequests: document.getElementById('freeLiRequests'),
    freeAutoApply: document.getElementById('freeAutoApply'),
    proResume: document.getElementById('proResume'),
    proAi: document.getElementById('proAi'),
    proLiRequestsPerCampaign: document.getElementById('proLiRequestsPerCampaign'),
    freeLiRequestsPerCampaign: document.getElementById('freeLiRequestsPerCampaign'),
  };

  const subsState = { page: 1, pageSize: 8, search: '', filter: 'all', sort: 'createdAt', dir: 'desc' };
  const txState = { status: 'all', search: '' };
  let billingSettings = null;
  let billingBlocked = false;
  let grantTarget = null;
  let revokeTarget = null;

  const inr = (value) => `₹${Number(value || 0).toLocaleString('en-IN')}`;
  const fmtDate = (iso) => {
    if (!iso) return '—';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
  };
  const fmtDateTime = (iso) => {
    if (!iso) return '—';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  };
  const pretty = (value) => String(value || '').replace(/_/g, ' ');

  function setSubsStatus(el, message, isError = false) {
    el.textContent = message;
    el.classList.toggle('hidden', !message);
    el.classList.toggle('is-error', Boolean(isError));
  }

  async function billingFetch(path, options = {}) {
    const token = localStorage.getItem('hamzooh_token')
      || localStorage.getItem('hamzo_token')
      || localStorage.getItem('mailmind_token')
      || '';
    let userEmail = '';
    try {
      const stored = localStorage.getItem('wayin_user') || localStorage.getItem('hamzooh_user') || '';
      userEmail = JSON.parse(stored)?.email || '';
    } catch {}
    const headers = {
      ...(options.headers || {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(userEmail ? { 'X-User-Email': userEmail } : {}),
    };
    const res = await fetch(path, { ...options, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status;
      err.code = data.code || '';
      throw err;
    }
    return data;
  }

  function billingPost(path, body) {
    return billingFetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
  }

  function statCard(label, value, hint, tone = '') {
    return `
      <div class="subs-stat ${tone}">
        <span class="subs-stat-label">${escapeHtml(label)}</span>
        <strong class="subs-stat-value">${escapeHtml(value)}</strong>
        ${hint ? `<span class="subs-stat-hint">${escapeHtml(hint)}</span>` : ''}
      </div>
    `;
  }

  function renderStats(stats) {
    const t = stats.totals || {};
    subsStats.innerHTML = [
      statCard('Registered users', t.users || 0, 'Accounts in billing store'),
      statCard('Free users', t.free || 0, 'No active entitlement'),
      statCard('Active Pro', t.pro || 0, 'Paid + admin granted', 'is-accent'),
      statCard('Pro monthly', t.monthly || 0, 'Active paid monthly'),
      statCard('Pro yearly', t.yearly || 0, 'Active paid yearly'),
      statCard('Admin granted', t.adminGranted || 0, 'Manual premium, no payment'),
      statCard('Expired', t.expired || 0, 'Downgraded to Free'),
      statCard('Cancelled', t.cancelled || 0, 'Cancelled subscriptions'),
      statCard('Payments', `${t.paymentsOk || 0}`, `${t.paymentsFailed || 0} failed`, ''),
      statCard('Total revenue', inr(t.revenue || 0), `${inr(stats.revenue?.thisMonth || 0)} this month`, 'is-gold'),
    ].join('');

    const rzp = stats.razorpay || {};
    subsRevenue.innerHTML = `
      <div class="subs-revenue-card">
        <h4>Revenue</h4>
        <div class="subs-rev-grid">
          <div><span>Total</span><strong>${inr(stats.revenue?.total || 0)}</strong></div>
          <div><span>Monthly plans</span><strong>${inr(stats.revenue?.monthly || 0)}</strong></div>
          <div><span>Yearly plans</span><strong>${inr(stats.revenue?.yearly || 0)}</strong></div>
          <div><span>This month</span><strong>${inr(stats.revenue?.thisMonth || 0)}</strong></div>
        </div>
      </div>
      <div class="subs-revenue-card">
        <h4>Purchases & conversion</h4>
        <div class="subs-rev-grid">
          <div><span>Monthly purchases</span><strong>${t.monthlyPurchases || 0}</strong></div>
          <div><span>Yearly purchases</span><strong>${t.yearlyPurchases || 0}</strong></div>
          <div><span>Successful payments</span><strong>${t.paymentsOk || 0}</strong></div>
          <div><span>Conversion rate</span><strong>${t.conversionRate || 0}%</strong></div>
        </div>
      </div>
      <div class="subs-revenue-card">
        <h4>Gateway</h4>
        <ul class="subs-gateway">
          <li><span>Razorpay keys</span><b class="${rzp.configured ? 'ok' : 'off'}">${rzp.configured ? 'Configured' : 'Not configured'}</b></li>
          <li><span>Recurring plans</span><b class="${rzp.recurring ? 'ok' : 'off'}">${rzp.recurring ? 'Enabled' : 'One-time orders'}</b></li>
          <li><span>Webhook secret</span><b class="${rzp.webhook ? 'ok' : 'off'}">${rzp.webhook ? 'Verified on receipt' : 'Not set'}</b></li>
          <li><span>Yearly saving</span><b class="ok">${inr(stats.settings?.savings?.saved || 0)} (${stats.settings?.savings?.percent || 0}%)</b></li>
        </ul>
      </div>
    `;
  }

  function applySettingsToForm(settings) {
    billingSettings = settings;
    const set = (input, value) => { if (input) input.value = value === null || value === undefined ? '' : value; };
    set(subsInputs.priceMonthly, settings.prices?.pro_monthly);
    set(subsInputs.priceYearly, settings.prices?.pro_yearly);
    set(subsInputs.freeContacts, settings.contactUnlockFree);
    set(subsInputs.freeResume, settings.limits?.free?.resume_tailor);
    set(subsInputs.freeAi, settings.limits?.free?.ai_comm);
    set(subsInputs.freeLiCampaigns, settings.limits?.free?.linkedin_campaign);
    set(subsInputs.freeLiRequests, settings.limits?.free?.linkedin_request);
    set(subsInputs.freeAutoApply, settings.limits?.free?.auto_apply);
    set(subsInputs.proResume, settings.limits?.pro?.resume_tailor);
    set(subsInputs.proAi, settings.limits?.pro?.ai_comm);
    set(subsInputs.proLiRequestsPerCampaign, settings.campaignRequests?.pro);
    set(subsInputs.freeLiRequestsPerCampaign, settings.campaignRequests?.free);

    const enabled = Boolean(settings.globalPremiumEnabled);
    premiumToggle.setAttribute('aria-checked', enabled ? 'true' : 'false');
    premiumToggle.classList.toggle('is-on', enabled);
    premiumToggleLabel.textContent = enabled ? 'ENABLED' : 'DISABLED';
    premiumStatePill.textContent = enabled ? 'Premium: ON' : 'Premium: OFF';
    premiumStatePill.className = `subs-live-pill ${enabled ? 'is-on' : 'is-off'}`;
    premiumSwitchHint.textContent = enabled
      ? 'On — Free limits, pricing, upgrades and Razorpay checkout are active. Paid and granted Pro accounts get full access.'
      : 'Off — the app behaves exactly as it did before subscriptions: no limits, no pricing, upgrades disabled. Saved records are kept.';
    subsSettingsMeta.textContent = settings.updatedAt
      ? `Last updated ${fmtDateTime(settings.updatedAt)}${settings.updatedBy ? ` by ${settings.updatedBy}` : ''}`
      : 'Using default prices and limits.';
  }

  function renderUsers(data) {
    const rows = Array.isArray(data.users) ? data.users : [];
    subsUserCount.textContent = `${data.total || 0} user${data.total === 1 ? '' : 's'}`;
    subsUsersEmpty.classList.toggle('hidden', rows.length > 0);

    subsUsersBody.innerHTML = rows.map((row) => {
      const initials = String(row.displayName || row.email || 'U').trim().slice(0, 1).toUpperCase();
      const isGrant = row.source === 'admin';
      const actions = [
        `<button type="button" class="subs-row-btn" data-detail="${escapeHtml(row.id)}">Details</button>`,
        isGrant
          ? `<button type="button" class="subs-row-btn is-danger" data-revoke="${escapeHtml(row.id)}" data-label="${escapeHtml(row.email)}">Revoke</button>`
          : `<button type="button" class="subs-row-btn is-accent" data-grant="${escapeHtml(row.id)}" data-label="${escapeHtml(row.email)}">Enable Premium</button>`,
      ];
      return `
        <tr>
          <td>
            <div class="candidate-person">
              <span class="candidate-avatar subs-avatar">${escapeHtml(initials)}</span>
              <div>
                <strong>${escapeHtml(row.displayName || 'Unnamed user')}</strong>
                <small>${escapeHtml(row.email)}</small>
              </div>
            </div>
          </td>
          <td><span class="plan-chip ${row.plan === 'pro' ? 'is-pro' : ''}">${row.plan === 'pro' ? 'Pro' : 'Free'}</span></td>
          <td class="candidate-muted">${escapeHtml(pretty(row.cycle) || '—')}</td>
          <td><span class="status-chip is-${escapeHtml(String(row.status).replace(/\s+/g, '_'))}">${escapeHtml(pretty(row.status))}</span></td>
          <td class="candidate-muted">${row.source === 'razorpay' ? 'Razorpay' : row.source === 'admin' ? 'Admin grant' : 'Free'}</td>
          <td class="hide-sm candidate-muted">${escapeHtml(fmtDate(row.expiryDate))}</td>
          <td class="hide-sm candidate-muted">${row.payments || 0}</td>
          <td><div class="subs-row-actions">${actions.join('')}</div></td>
        </tr>
      `;
    }).join('');

    subsUsersBody.querySelectorAll('[data-grant]').forEach((btn) => {
      btn.addEventListener('click', () => openGrant(btn.dataset.grant, btn.dataset.label));
    });
    subsUsersBody.querySelectorAll('[data-revoke]').forEach((btn) => {
      btn.addEventListener('click', () => openRevoke(btn.dataset.revoke, btn.dataset.label));
    });
    subsUsersBody.querySelectorAll('[data-detail]').forEach((btn) => {
      btn.addEventListener('click', () => openUserDetail(btn.dataset.detail));
    });

    const pages = data.pages || 1;
    subsPager.innerHTML = `
      <button type="button" class="subs-row-btn" data-page="prev" ${data.page <= 1 ? 'disabled' : ''}>← Prev</button>
      <span>Page ${data.page || 1} of ${pages}</span>
      <button type="button" class="subs-row-btn" data-page="next" ${data.page >= pages ? 'disabled' : ''}>Next →</button>
    `;
    subsPager.querySelector('[data-page="prev"]')?.addEventListener('click', () => { subsState.page = Math.max(1, subsState.page - 1); loadSubsUsers(); });
    subsPager.querySelector('[data-page="next"]')?.addEventListener('click', () => { subsState.page = Math.min(pages, subsState.page + 1); loadSubsUsers(); });
  }

  async function loadSubsUsers() {
    const qs = new URLSearchParams({
      page: String(subsState.page),
      pageSize: String(subsState.pageSize),
      filter: subsState.filter,
      sort: subsState.sort,
      dir: subsState.dir,
    });
    if (subsState.search) qs.set('search', subsState.search);
    try {
      const data = await billingFetch(`/api/admin/billing/users?${qs.toString()}`);
      renderUsers(data);
    } catch (err) {
      handleBillingError(err);
    }
  }

  function renderTransactions(data) {
    const rows = Array.isArray(data.transactions) ? data.transactions : [];
    subsTxCount.textContent = `${data.total || 0} payment${data.total === 1 ? '' : 's'}`;
    subsTxEmpty.classList.toggle('hidden', rows.length > 0);
    subsTxBody.innerHTML = rows.map((p) => `
      <tr>
        <td class="candidate-muted">${escapeHtml(fmtDate(p.paidAt || p.createdAt))}</td>
        <td>
          <strong>${escapeHtml(p.userName || '—')}</strong>
          <div class="subs-sub">${escapeHtml(p.userEmail || '')}</div>
        </td>
        <td class="candidate-muted">${p.billingCycle === 'yearly' ? 'Yearly' : 'Monthly'}</td>
        <td>${escapeHtml(inr(p.amount))}</td>
        <td><span class="status-chip is-${escapeHtml(String(p.status).replace(/\s+/g, '_'))}">${escapeHtml(pretty(p.status))}</span></td>
        <td class="hide-sm subs-mono">${escapeHtml(p.razorpayPaymentId || '—')}</td>
        <td class="hide-sm subs-mono">${escapeHtml(p.razorpayOrderId || p.razorpaySubscriptionId || '—')}</td>
      </tr>
    `).join('');
  }

  async function loadTransactions() {
    const qs = new URLSearchParams({ status: txState.status, pageSize: '12' });
    if (txState.search) qs.set('search', txState.search);
    try {
      const data = await billingFetch(`/api/admin/billing/transactions?${qs.toString()}`);
      renderTransactions(data);
    } catch (err) {
      handleBillingError(err);
    }
  }

  async function loadBilling() {
    subsRefreshBtn.disabled = true;
    subsRefreshBtn.textContent = 'Refreshing…';
    try {
      const [stats, settings] = await Promise.all([
        billingFetch('/api/admin/billing/stats'),
        billingFetch('/api/admin/billing/settings'),
      ]);
      billingBlocked = false;
      renderStats(stats);
      applySettingsToForm(settings);
      await Promise.all([loadSubsUsers(), loadTransactions()]);
    } catch (err) {
      handleBillingError(err);
    } finally {
      subsRefreshBtn.disabled = false;
      subsRefreshBtn.textContent = 'Refresh';
    }
  }

  function handleBillingError(err) {
    const message = err?.status === 403
      ? 'Admin access required. Set ADMIN_EMAILS in .env, or sign in with the connected Gmail owner account.'
      : err?.message || 'Billing request failed.';
    if (err?.status === 403) {
      billingBlocked = true;
      subsStats.innerHTML = `<div class="subs-blocked">${escapeHtml(message)}</div>`;
    }
    showToast(message, true);
  }

  /* Grant / revoke / details */

  function openGrant(id, label) {
    grantTarget = { id, label };
    grantUserLine.textContent = label ? `${label}` : '';
    grantReason.value = '';
    grantDays.value = '';
    setSubsStatus(grantStatus, '');
    grantModal.classList.remove('hidden');
    grantReason.focus();
  }

  function closeGrant() {
    grantModal.classList.add('hidden');
    grantTarget = null;
  }

  async function submitGrant() {
    if (!grantTarget) return;
    const reason = grantReason.value.trim();
    if (!reason) {
      setSubsStatus(grantStatus, 'Add a short reason — it is stored in the audit log.', true);
      return;
    }
    grantSubmit.disabled = true;
    setSubsStatus(grantStatus, 'Granting premium…');
    try {
      await billingPost(`/api/admin/billing/users/${encodeURIComponent(grantTarget.id)}/grant`, {
        reason,
        expiryDays: grantDays.value ? Number(grantDays.value) : 0,
      });
      showToast('Premium granted.');
      closeGrant();
      await loadBilling();
    } catch (err) {
      setSubsStatus(grantStatus, err.message || 'Could not grant premium.', true);
    } finally {
      grantSubmit.disabled = false;
    }
  }

  function openRevoke(id, label) {
    revokeTarget = { id, label };
    revokeUserLine.textContent = label ? `${label}` : '';
    revokeReason.value = '';
    setSubsStatus(revokeStatus, '');
    revokeModal.classList.remove('hidden');
    revokeReason.focus();
  }

  function closeRevoke() {
    revokeModal.classList.add('hidden');
    revokeTarget = null;
  }

  async function submitRevoke() {
    if (!revokeTarget) return;
    revokeSubmit.disabled = true;
    setSubsStatus(revokeStatus, 'Revoking…');
    try {
      const result = await billingPost(`/api/admin/billing/users/${encodeURIComponent(revokeTarget.id)}/revoke`, {
        reason: revokeReason.value.trim() || 'Manual premium revoked',
      });
      showToast(result.keptPaidSubscription ? 'Grant revoked — paid subscription kept.' : 'Premium access revoked.');
      closeRevoke();
      await loadBilling();
    } catch (err) {
      setSubsStatus(revokeStatus, err.message || 'Could not revoke premium.', true);
    } finally {
      revokeSubmit.disabled = false;
    }
  }

  async function openUserDetail(id) {
    userModalTitle.textContent = 'Loading…';
    userModalBody.innerHTML = '<p class="candidate-muted">Fetching account history…</p>';
    userModal.classList.remove('hidden');
    try {
      const data = await billingFetch(`/api/admin/billing/users/${encodeURIComponent(id)}`);
      const user = data.user || {};
      const snap = data.snapshot || {};
      userModalTitle.textContent = user.displayName || user.email || 'User';
      const subs = data.subscriptions || [];
      const payments = data.payments || [];
      const grants = data.grants || [];
      const audit = data.audit || [];

      const subsRows = subs.length
        ? subs.map((s) => `
            <tr>
              <td>${escapeHtml(s.billingCycle === 'yearly' ? 'Yearly' : 'Monthly')}</td>
              <td><span class="status-chip is-${escapeHtml(String(s.status).replace(/\s+/g, '_'))}">${escapeHtml(pretty(s.status))}</span></td>
              <td>${escapeHtml(fmtDate(s.startDate))}</td>
              <td>${escapeHtml(fmtDate(s.expiryDate))}</td>
              <td class="candidate-muted">${s.source === 'admin' ? 'Admin grant' : 'Razorpay'}</td>
              <td class="subs-mono">${escapeHtml(s.razorpayPaymentId || '—')}</td>
            </tr>
          `).join('')
        : '<tr><td colspan="6" class="candidate-muted">No subscription records.</td></tr>';

      const payRows = payments.length
        ? payments.map((p) => `
            <tr>
              <td>${escapeHtml(fmtDate(p.paidAt || p.createdAt))}</td>
              <td>${escapeHtml(p.billingCycle === 'yearly' ? 'Yearly' : 'Monthly')}</td>
              <td>${escapeHtml(inr(p.amount))}</td>
              <td><span class="status-chip is-${escapeHtml(String(p.status).replace(/\s+/g, '_'))}">${escapeHtml(pretty(p.status))}</span></td>
              <td class="subs-mono">${escapeHtml(p.razorpayPaymentId || '—')}</td>
            </tr>
          `).join('')
        : '<tr><td colspan="5" class="candidate-muted">No payments — this account never paid.</td></tr>';

      const grantRows = grants.length
        ? grants.map((g) => `
            <li>
              <strong>${escapeHtml(pretty(g.status))}</strong>
              <span>${escapeHtml(fmtDate(g.grantDate))} → ${escapeHtml(g.expiryDate ? fmtDate(g.expiryDate) : 'no expiry')}</span>
              <small>${escapeHtml(g.reason || 'No reason recorded')}${g.grantedByEmail ? ` · by ${escapeHtml(g.grantedByEmail)}` : ''}</small>
            </li>
          `).join('')
        : '<li class="candidate-muted">No manual grants.</li>';

      const auditRows = audit.length
        ? audit.map((a) => `
            <li>
              <strong>${escapeHtml(pretty(a.action))}</strong>
              <span>${escapeHtml(fmtDateTime(a.timestamp))}${a.adminEmail ? ` · ${escapeHtml(a.adminEmail)}` : ''}</span>
              <small>${escapeHtml(a.previousStatus || '—')} → ${escapeHtml(a.newStatus || '—')}${a.reason ? ` · ${escapeHtml(a.reason)}` : ''}</small>
            </li>
          `).join('')
        : '<li class="candidate-muted">No audit entries.</li>';

      userModalBody.innerHTML = `
        <div class="subs-user-meta">
          <div><span>Email</span><strong>${escapeHtml(user.email || '—')}</strong></div>
          <div><span>Registered</span><strong>${escapeHtml(fmtDate(user.createdAt))}</strong></div>
          <div><span>Current plan</span><strong>${escapeHtml(snap.plan?.name || 'Free')}</strong></div>
          <div><span>Access source</span><strong>${escapeHtml(snap.plan?.source || 'free')}</strong></div>
          <div><span>Subscription</span><strong>${escapeHtml(snap.subscription ? `${snap.subscription.cycle} · ${snap.subscription.status}` : 'None')}</strong></div>
          <div><span>Expires</span><strong>${escapeHtml(fmtDate(snap.subscription?.expiryDate || snap.grant?.expiryDate))}</strong></div>
        </div>

        <h4 class="subs-user-h">Subscription history</h4>
        <div class="subs-table-wrap">
          <table class="subs-table">
            <thead><tr><th>Cycle</th><th>Status</th><th>Started</th><th>Expiry</th><th>Source</th><th>Payment</th></tr></thead>
            <tbody>${subsRows}</tbody>
          </table>
        </div>

        <h4 class="subs-user-h">Payment history</h4>
        <div class="subs-table-wrap">
          <table class="subs-table">
            <thead><tr><th>Date</th><th>Plan</th><th>Amount</th><th>Status</th><th>Razorpay payment</th></tr></thead>
            <tbody>${payRows}</tbody>
          </table>
        </div>

        <div class="subs-user-cols">
          <div>
            <h4 class="subs-user-h">Manual grants</h4>
            <ul class="subs-timeline">${grantRows}</ul>
          </div>
          <div>
            <h4 class="subs-user-h">Audit log</h4>
            <ul class="subs-timeline">${auditRows}</ul>
          </div>
        </div>
      `;
    } catch (err) {
      userModalBody.innerHTML = `<p class="subs-status is-error">${escapeHtml(err.message || 'Could not load this user.')}</p>`;
    }
  }

  /* Wiring */

  premiumToggle.addEventListener('click', async () => {
    const next = premiumToggle.getAttribute('aria-checked') !== 'true';
    const message = next
      ? 'Enable premium features?\n\nFree/Pro limits, pricing on the landing page, upgrades and Razorpay checkout become active immediately.'
      : 'Disable premium features?\n\nEvery account returns to the original unlimited behaviour. Paid subscriptions, grants, payments and usage records are kept and restored when you switch it back on.';
    if (!window.confirm(message)) return;
    premiumToggle.disabled = true;
    try {
      await billingPost('/api/admin/billing/premium-toggle', {
        enabled: next,
        reason: 'Toggled from the admin console',
      });
      showToast(next ? 'Premium enabled — plans are live.' : 'Premium disabled — original behaviour restored.');
      await loadBilling();
    } catch (err) {
      handleBillingError(err);
    } finally {
      premiumToggle.disabled = false;
    }
  });

  subsSettingsSave.addEventListener('click', async () => {
    const num = (el) => Math.max(0, Number(el.value) || 0);
    const numOrNull = (el) => (String(el.value).trim() === '' ? null : Math.max(0, Number(el.value) || 0));
    const patch = {
      prices: {
        pro_monthly: num(subsInputs.priceMonthly),
        pro_yearly: num(subsInputs.priceYearly),
      },
      contactUnlockFree: num(subsInputs.freeContacts),
      limits: {
        free: {
          resume_tailor: num(subsInputs.freeResume),
          ai_comm: num(subsInputs.freeAi),
          linkedin_campaign: num(subsInputs.freeLiCampaigns),
          linkedin_request: num(subsInputs.freeLiRequests),
          auto_apply: num(subsInputs.freeAutoApply),
        },
        pro: {
          resume_tailor: num(subsInputs.proResume),
          ai_comm: num(subsInputs.proAi),
        },
      },
      campaignRequests: {
        free: numOrNull(subsInputs.freeLiRequestsPerCampaign),
        pro: numOrNull(subsInputs.proLiRequestsPerCampaign),
      },
    };
    subsSettingsSave.disabled = true;
    setSubsStatus(subsSettingsStatus, 'Saving…');
    try {
      const result = await billingFetch('/api/admin/billing/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      applySettingsToForm(result.settings || { ...billingSettings, ...patch });
      setSubsStatus(subsSettingsStatus, '✓ Saved. New limits apply to the next request.');
      showToast('Billing settings saved.');
      await loadBilling();
    } catch (err) {
      setSubsStatus(subsSettingsStatus, err.message || 'Could not save settings.', true);
    } finally {
      subsSettingsSave.disabled = false;
    }
  });

  subsSweepBtn.addEventListener('click', async () => {
    subsSweepBtn.disabled = true;
    try {
      const result = await billingPost('/api/admin/billing/sweep');
      showToast(`Expiry sweep finished — ${result.changed || 0} record${result.changed === 1 ? '' : 's'} updated.`);
      await loadBilling();
    } catch (err) {
      handleBillingError(err);
    } finally {
      subsSweepBtn.disabled = false;
    }
  });

  subsRefreshBtn.addEventListener('click', loadBilling);

  subsCsvBtn.addEventListener('click', () => {
    window.open('/api/admin/billing/export.csv', '_blank');
  });

  let subsSearchTimer = null;
  subsUserSearch.addEventListener('input', () => {
    clearTimeout(subsSearchTimer);
    subsSearchTimer = setTimeout(() => {
      subsState.search = subsUserSearch.value.trim();
      subsState.page = 1;
      loadSubsUsers();
    }, 280);
  });

  subsUserFilter.addEventListener('change', () => {
    subsState.filter = subsUserFilter.value;
    subsState.page = 1;
    loadSubsUsers();
  });

  subsUserSort.addEventListener('change', () => {
    const [sort, dir] = subsUserSort.value.split(':');
    subsState.sort = sort;
    subsState.dir = dir;
    subsState.page = 1;
    loadSubsUsers();
  });

  let txSearchTimer = null;
  subsTxStatus.addEventListener('change', () => {
    txState.status = subsTxStatus.value;
    loadTransactions();
  });
  subsTxSearch.addEventListener('input', () => {
    clearTimeout(txSearchTimer);
    txSearchTimer = setTimeout(() => {
      txState.search = subsTxSearch.value.trim();
      loadTransactions();
    }, 280);
  });

  grantClose.addEventListener('click', closeGrant);
  grantCancel.addEventListener('click', closeGrant);
  grantSubmit.addEventListener('click', submitGrant);
  grantModal.addEventListener('click', (event) => { if (event.target === grantModal) closeGrant(); });

  revokeClose.addEventListener('click', closeRevoke);
  revokeCancel.addEventListener('click', closeRevoke);
  revokeSubmit.addEventListener('click', submitRevoke);
  revokeModal.addEventListener('click', (event) => { if (event.target === revokeModal) closeRevoke(); });

  userModalClose.addEventListener('click', () => userModal.classList.add('hidden'));
  userModal.addEventListener('click', (event) => { if (event.target === userModal) userModal.classList.add('hidden'); });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (!grantModal.classList.contains('hidden')) closeGrant();
    if (!revokeModal.classList.contains('hidden')) closeRevoke();
    userModal.classList.add('hidden');
  });

  /* ─── Automatic job feed + daily digest controls ─── */
  const jobFeedStatusBadge = document.getElementById('jobFeedStatusBadge');
  const jobAutomationStatus = document.getElementById('jobAutomationStatus');
  const jobAutomationSummary = document.getElementById('jobAutomationSummary');
  const jobFeedSources = document.getElementById('jobFeedSources');
  const jobFeedDryRun = document.getElementById('jobFeedDryRun');
  const jobFeedRunBtn = document.getElementById('jobFeedRunBtn');
  const jobFeedRefreshBtn = document.getElementById('jobFeedRefreshBtn');
  const jobDigestPreviewBtn = document.getElementById('jobDigestPreviewBtn');
  const jobDigestSendBtn = document.getElementById('jobDigestSendBtn');
  const jobDigestForce = document.getElementById('jobDigestForce');
  const reviewQueueList = document.getElementById('reviewQueueList');
  const reviewQueueCount = document.getElementById('reviewQueueCount');
  const reviewQueueRefreshBtn = document.getElementById('reviewQueueRefreshBtn');
  const reviewQueueApproveAllBtn = document.getElementById('reviewQueueApproveAllBtn');
  const discoveryOverview = document.getElementById('discoveryOverview');
  const pipelineRunBtn = document.getElementById('pipelineRunBtn');
  const discoveryRunBtn = document.getElementById('discoveryRunBtn');
  const verificationRunBtn = document.getElementById('verificationRunBtn');
  const companyRegistryList = document.getElementById('companyRegistryList');
  const companyRegistryCount = document.getElementById('companyRegistryCount');
  const companySearch = document.getElementById('companySearch');
  const companyRegistryRefreshBtn = document.getElementById('companyRegistryRefreshBtn');
  const companyAddName = document.getElementById('companyAddName');
  const companyAddWebsite = document.getElementById('companyAddWebsite');
  const companyAddCareerUrl = document.getElementById('companyAddCareerUrl');
  const companyAddVerify = document.getElementById('companyAddVerify');
  const companyAddBtn = document.getElementById('companyAddBtn');
  const companyImportSheetUrl = document.getElementById('companyImportSheetUrl');
  const companyImportFile = document.getElementById('companyImportFile');
  const companyImportText = document.getElementById('companyImportText');
  const companyImportVerify = document.getElementById('companyImportVerify');
  const companyImportLimit = document.getElementById('companyImportLimit');
  const companyImportBtn = document.getElementById('companyImportBtn');
  const companyImportStatus = document.getElementById('companyImportStatus');
  const companyImportResult = document.getElementById('companyImportResult');
  const verificationList = document.getElementById('verificationList');
  const verificationFilter = document.getElementById('verificationFilter');
  const verificationRefreshBtn = document.getElementById('verificationRefreshBtn');

  function setJobAutomationStatus(message, isError = false) {
    if (!jobAutomationStatus) return;
    jobAutomationStatus.textContent = message || '';
    jobAutomationStatus.classList.toggle('hidden', !message);
    jobAutomationStatus.classList.toggle('is-error', Boolean(isError));
  }

  async function jobAdminJson(url, options = {}) {
    const isForm = typeof FormData !== 'undefined' && options.body instanceof FormData;
    const headers = isForm
      ? { ...(options.headers || {}) }
      : { 'Content-Type': 'application/json', ...(options.headers || {}) };
    const res = await fetch(url, {
      cache: 'no-store',
      ...options,
      headers,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const error = new Error(data.error || `Request failed (${res.status})`);
      error.status = res.status;
      error.payload = data;
      throw error;
    }
    return data;
  }

  // Long admin jobs (pipeline, collection, discovery, verification) run in the
  // background on the server and return immediately, because proxies like
  // Cloudflare abort requests at ~100s with a 524. Poll until the job ends.
  async function waitForAdminJob(key, onUpdate) {
    const startedAt = Date.now();
    for (;;) {
      const data = await jobAdminJson(`/api/admin/job-feed/jobs/${encodeURIComponent(key)}`);
      const job = data.job || {};
      if (onUpdate) onUpdate(job);
      if (!job.running) return job;
      if (Date.now() - startedAt > 3 * 60 * 60 * 1000) {
        throw new Error('Still running in the background after 3 hours. Refresh the page later to see the result.');
      }
      await new Promise((resolve) => setTimeout(resolve, 4000));
    }
  }

  let pipelineWatcherActive = false;

  async function watchPipelineJob() {
    if (!pipelineRunBtn || pipelineWatcherActive) return;
    pipelineWatcherActive = true;
    const originalLabel = pipelineRunBtn.textContent;
    pipelineRunBtn.disabled = true;
    pipelineRunBtn.textContent = 'Pipeline running…';
    setJobAutomationStatus('Running full discovery + verification pipeline in the background… this can take several minutes. You can keep this page open; it updates automatically.');
    try {
      const job = await waitForAdminJob('pipeline');
      const report = job.result || {};
      const totals = report.ats?.totals || {};
      if (job.ok) {
        setJobAutomationStatus(`Pipeline done in ${Math.round((job.durationMs || report.durationMs || 0) / 1000)}s: ${totals.published || 0} new published, ${totals.queued || 0} queued, ${report.custom?.jobsFound || 0} custom portal jobs found${report.stoppedByBudget ? ', stopped at time budget' : ''}.`);
      } else {
        setJobAutomationStatus(`Pipeline failed: ${job.error || 'one or more stages failed. Check the overview below.'}`, true);
      }
      await loadJobAutomation();
    } catch (err) {
      setJobAutomationStatus(err.message || 'Pipeline run failed.', true);
    } finally {
      pipelineWatcherActive = false;
      if (pipelineRunBtn) {
        pipelineRunBtn.disabled = false;
        pipelineRunBtn.textContent = originalLabel;
      }
    }
  }

  function renderJobAutomationSummary(feed, digest) {
    if (!jobAutomationSummary) return;
    const last = feed.lastRun;
    const failed = Array.isArray(last?.sources) ? last.sources.filter((source) => !source.ok) : [];
    const lines = [];
    lines.push(`<strong>Feed:</strong> ${feed.jobs.total} jobs (${feed.jobs.auto} auto) · ${feed.sources.enabled} enabled sources · ${feed.review.pending} pending review`);
    if (last) {
      lines.push(`Last collection: ${escapeHtml(new Date(last.finishedAt || last.startedAt).toLocaleString())}${last.dryRun ? ' (dry run)' : ''} · ${last.totals?.published || 0} published · ${last.totals?.queued || 0} queued · ${last.totals?.expired || 0} expired · ${failed.length} source failures`);
    } else {
      lines.push('No collection has run yet.');
    }
    if (digest) {
      const smtp = digest.smtp?.configured ? `${digest.smtp.provider} (${digest.smtp.fromEmail})` : 'NOT CONFIGURED';
      lines.push(`<strong>Digest:</strong> ${digest.users} users · ${digest.profilesSynced} synced profiles · threshold ${digest.threshold}% · ${escapeHtml(digest.timezone)} · ${digest.hour}:00 · today sent ${digest.today?.sent || 0} / failed ${digest.today?.failed || 0}`);
      lines.push(`SMTP: ${escapeHtml(smtp)}${digest.lastRun ? ` · last run ${escapeHtml(new Date(digest.lastRun.at).toLocaleString())} (${digest.lastRun.sent || 0} sent, ${digest.lastRun.failed || 0} failed)` : ''}`);
    }
  }

  async function loadReviewQueue() {
    if (!reviewQueueList) return;
    try {
      const data = await jobAdminJson('/api/admin/job-feed/review?status=pending&limit=100');
      const items = Array.isArray(data.items) ? data.items : [];
      if (reviewQueueCount) reviewQueueCount.textContent = `(${data.counts?.pending || items.length} pending)`;
      if (!items.length) {
        reviewQueueList.innerHTML = '<div class="empty-state"><span class="empty-icon">📋</span><p>No pending review items.</p></div>';
        return;
      }
      reviewQueueList.innerHTML = items.map((item) => {
        const job = item.job || {};
        const skills = Array.isArray(job.mustHaveSkills) ? job.mustHaveSkills.slice(0, 6).join(', ') : '';
        const confidence = job.ingestion?.confidence || 'unknown';
        const reason = job.ingestion?.reason || '';
        const location = job.filters?.location || '';
        const apply = job.applyLink || '';
        return `
          <div class="contact-item" style="align-items:flex-start;gap:12px;">
            <div class="contact-info" style="min-width:0;flex:1;">
              <strong>${escapeHtml(job.role || 'Fresher role')} · ${escapeHtml(job.company || 'Company')}</strong>
              <div class="contact-meta">${escapeHtml([location, confidence + ' confidence', reason, item.sourceId].filter(Boolean).join(' · '))}</div>
              ${skills ? `<div class="contact-details">Skills: ${escapeHtml(skills)}</div>` : ''}
              ${apply ? `<div class="contact-details"><a href="${escapeHtml(apply)}" target="_blank" rel="noopener noreferrer">View original posting</a></div>` : ''}
              <div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap;">
                <button type="button" class="btn btn-primary btn-sm review-approve" data-id="${escapeHtml(item.id)}">Approve &amp; publish</button>
                <button type="button" class="btn btn-ghost btn-sm review-reject" data-id="${escapeHtml(item.id)}">Reject</button>
              </div>
            </div>
          </div>`;
      }).join('');
      reviewQueueList.querySelectorAll('.review-approve').forEach((btn) => {
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try {
            await jobAdminJson(`/api/admin/job-feed/review/${encodeURIComponent(btn.dataset.id)}/approve`, { method: 'POST', body: '{}' });
            showToast('Job approved and published.');
            await loadJobAutomation();
          } catch (err) {
            setJobAutomationStatus(err.message, true);
            btn.disabled = false;
          }
        });
      });
      reviewQueueList.querySelectorAll('.review-reject').forEach((btn) => {
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try {
            await jobAdminJson(`/api/admin/job-feed/review/${encodeURIComponent(btn.dataset.id)}/reject`, { method: 'POST', body: JSON.stringify({ reason: 'Rejected from admin review queue' }) });
            showToast('Job rejected.');
            await loadJobAutomation();
          } catch (err) {
            setJobAutomationStatus(err.message, true);
            btn.disabled = false;
          }
        });
      });
    } catch (err) {
      reviewQueueList.innerHTML = `<div class="empty-state"><p>${escapeHtml(err.message || 'Could not load review queue.')}</p></div>`;
    }
  }

  async function loadDiscoveryOverview() {
    if (!discoveryOverview) return;
    try {
      const data = await jobAdminJson('/api/admin/job-feed/discovery');
      const reg = data.registry || {};
      const report = data.pipeline || null;
      const counts = reg.byAts || {};
      const atsText = Object.entries(counts).map(([key, value]) => `${key}: ${value}`).join(' · ') || 'none';
      const searchConfigured = (data.search || []).filter((entry) => entry.configured).map((entry) => entry.label);
      const supported = ((data.providers && data.providers.supported) || []).map((entry) => entry.provider);
      const unsupported = ((data.providers && data.providers.unsupported) || []).map((entry) => entry.provider);
      const lines = [];
      lines.push(`<strong>Registry:</strong> ${reg.total || 0} companies · ${reg.verified || 0} verified · ${reg.withCareerPage || 0} with career page · ${reg.enabled || 0} enabled`);
      lines.push(`<strong>By source:</strong> ${escapeHtml(atsText)}`);
      lines.push(`<strong>Search discovery:</strong> ${searchConfigured.length ? escapeHtml(searchConfigured.join(', ') + ' configured') : 'not configured (no search API key) — seeded from existing app data only'}`);
      if (report) {
        const stages = (report.stages || []).map((stage) => `${stage.stage}${stage.skipped ? ' (skipped)' : (stage.ok ? '' : ' (failed)')}`).join(' → ');
        lines.push(`<strong>Last pipeline run:</strong> ${escapeHtml(new Date(report.finishedAt || report.startedAt).toLocaleString())} · ${Math.round((report.durationMs || 0) / 1000)}s${report.stoppedByBudget ? ' · time budget reached' : ''}${report.dryRun ? ' · dry run' : ''}`);
        lines.push(`<strong>Stages:</strong> ${escapeHtml(stages)}`);
        const ver = report.jobs?.verification || {};
        const verText = Object.entries(ver).map(([key, value]) => `${key}: ${value}`).join(' · ') || 'none';
        lines.push(`<strong>Jobs:</strong> ${report.jobs?.total || 0} total (${report.jobs?.auto || 0} auto) · verification ${escapeHtml(verText)}`);
      } else {
        lines.push('No pipeline run has been recorded yet.');
      }
      lines.push(`<strong>Supported providers:</strong> ${escapeHtml(supported.join(', '))}<br><strong>Not supported (no verified public API):</strong> ${escapeHtml(unsupported.join(', '))}`);
      const runningJobs = (Array.isArray(data.jobs) ? data.jobs : []).filter((job) => job && job.running);
      for (const job of runningJobs) {
        lines.push(`<strong>Running now:</strong> ${escapeHtml(job.label || job.key)} since ${escapeHtml(new Date(job.startedAt).toLocaleTimeString())} (background job)`);
      }
      discoveryOverview.innerHTML = lines.join('<br>');
      if (runningJobs.some((job) => job.key === 'pipeline')) watchPipelineJob();
    } catch (err) {
      discoveryOverview.textContent = err.message || 'Could not load discovery overview.';
    }
  }

  async function loadCompanyRegistry() {
    if (!companyRegistryList) return;
    try {
      const q = companySearch?.value.trim() || '';
      const data = await jobAdminJson(`/api/admin/job-feed/companies?limit=50&q=${encodeURIComponent(q)}`);
      const stats = data.stats || {};
      if (companyRegistryCount) companyRegistryCount.textContent = `(${data.total} shown · ${stats.total || 0} total · ${stats.verified || 0} verified)`;
      const items = Array.isArray(data.companies) ? data.companies : [];
      if (!items.length) {
        companyRegistryList.innerHTML = '<div class="empty-state"><span class="empty-icon">🏢</span><p>No companies match.</p></div>';
        return;
      }
      companyRegistryList.innerHTML = items.map((company) => {
        const meta = [
          company.atsProvider || 'custom',
          company.verificationStatus,
          company.enabled ? 'enabled' : 'disabled',
          company.sourceType,
          company.discoveryMethod,
        ].filter(Boolean).join(' · ');
        const last = company.lastSuccessfulRun ? new Date(company.lastSuccessfulRun).toLocaleString() : 'never';
        return `
          <div class="contact-item" style="align-items:flex-start;gap:12px;">
            <div class="contact-info" style="min-width:0;flex:1;">
              <strong>${escapeHtml(company.companyName)}</strong>
              <div class="contact-meta">${escapeHtml(meta)}</div>
              <div class="contact-details">${company.officialDomain ? `Site: ${escapeHtml(company.officialDomain)} · ` : ''}Last success: ${escapeHtml(last)}${company.failureCount ? ` · failures: ${company.failureCount}` : ''}</div>
              ${company.careerPageUrl ? `<div class="contact-details"><a href="${escapeHtml(company.careerPageUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(company.careerPageUrl)}</a></div>` : ''}
              ${company.notes ? `<div class="contact-details">${escapeHtml(company.notes)}</div>` : ''}
              <div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap;">
                <button type="button" class="btn btn-primary btn-sm company-verify" data-id="${escapeHtml(company.companyId)}">Re-verify</button>
                <button type="button" class="btn btn-secondary btn-sm company-crawl" data-id="${escapeHtml(company.companyId)}">Preview crawl</button>
                <button type="button" class="btn btn-ghost btn-sm company-toggle" data-id="${escapeHtml(company.companyId)}" data-enabled="${company.enabled ? '1' : '0'}">${company.enabled ? 'Disable' : 'Enable'}</button>
              </div>
            </div>
          </div>`;
      }).join('');
      companyRegistryList.querySelectorAll('.company-verify').forEach((btn) => {
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          setJobAutomationStatus('Verifying career portal…');
          try {
            const result = await jobAdminJson(`/api/admin/job-feed/companies/${encodeURIComponent(btn.dataset.id)}/verify`, { method: 'POST', body: '{}' });
            setJobAutomationStatus(result.ok ? 'Career portal verified.' : `Portal not verified: ${result.error || 'unverified'}`, !result.ok);
            await loadCompanyRegistry();
            await loadDiscoveryOverview();
          } catch (err) {
            setJobAutomationStatus(err.message || 'Verification failed.', true);
          } finally {
            btn.disabled = false;
          }
        });
      });
      companyRegistryList.querySelectorAll('.company-crawl').forEach((btn) => {
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          setJobAutomationStatus('Crawling career portal (preview only)…');
          try {
            const result = await jobAdminJson(`/api/admin/job-feed/companies/${encodeURIComponent(btn.dataset.id)}/crawl`, { method: 'POST', body: '{}' });
            if (!result.ok) {
              setJobAutomationStatus(`Crawl failed: ${result.error || 'unknown error'}`, true);
            } else {
              const titles = (result.jobs || []).slice(0, 5).map((job) => job.role).join('; ');
              setJobAutomationStatus(`Crawl via ${result.method || 'none'} found ${(result.jobs || []).length} posting(s) across ${result.pagesFetched || 0} page(s). ${titles}`);
            }
          } catch (err) {
            setJobAutomationStatus(err.message || 'Crawl failed.', true);
          } finally {
            btn.disabled = false;
          }
        });
      });
      companyRegistryList.querySelectorAll('.company-toggle').forEach((btn) => {
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try {
            await jobAdminJson(`/api/admin/job-feed/companies/${encodeURIComponent(btn.dataset.id)}`, {
              method: 'PATCH',
              body: JSON.stringify({ enabled: btn.dataset.enabled !== '1' }),
            });
            await loadCompanyRegistry();
          } catch (err) {
            setJobAutomationStatus(err.message || 'Could not update company.', true);
          } finally {
            btn.disabled = false;
          }
        });
      });
    } catch (err) {
      companyRegistryList.innerHTML = `<div class="empty-state"><p>${escapeHtml(err.message || 'Could not load company registry.')}</p></div>`;
    }
  }

  async function loadVerificationEvidence() {
    if (!verificationList) return;
    try {
      const status = verificationFilter?.value || 'all';
      const data = await jobAdminJson(`/api/admin/job-feed/verification?limit=50&status=${encodeURIComponent(status)}`);
      const items = Array.isArray(data.items) ? data.items : [];
      const rejected = Array.isArray(data.rejectedByGate) ? data.rejectedByGate : [];
      const countsText = Object.entries(data.counts || {}).map(([key, value]) => `${key}: ${value}`).join(' · ');
      if (!items.length && !rejected.length) {
        verificationList.innerHTML = `<div class="empty-state"><span class="empty-icon">🔎</span><p>No verification records${status !== 'all' ? ` for ${escapeHtml(status)}` : ''}.</p></div>`;
        return;
      }
      const rows = items.map((item) => {
        const evidence = Array.isArray(item.evidence) ? item.evidence.join(', ') : '';
        return `
          <div class="contact-item" style="align-items:flex-start;gap:12px;">
            <div class="contact-info" style="min-width:0;flex:1;">
              <strong>${escapeHtml(item.role || 'Role')} · ${escapeHtml(item.company || 'Company')}</strong>
              <div class="contact-meta">${escapeHtml([item.verificationStatus, item.ingestionStatus, item.provider, item.itRoleFamily, item.verificationReason].filter(Boolean).join(' · '))}</div>
              <div class="contact-details">${item.verifiedAt ? `Checked: ${escapeHtml(new Date(item.verifiedAt).toLocaleString())}` : 'Not yet verified'}${evidence ? ` · Evidence: ${escapeHtml(evidence)}` : ''}</div>
              ${item.applyLink ? `<div class="contact-details"><a href="${escapeHtml(item.applyLink)}" target="_blank" rel="noopener noreferrer">Apply link</a></div>` : ''}
            </div>
          </div>`;
      });
      const rejectedRows = rejected.map((item) => `
        <div class="contact-item" style="align-items:flex-start;gap:12px;">
          <div class="contact-info" style="min-width:0;flex:1;">
            <strong>${escapeHtml(item.role || 'Role')} · ${escapeHtml(item.company || 'Company')}</strong>
            <div class="contact-meta">${escapeHtml(['REJECTED_BY_GATE', item.reviewReason, item.reviewedAt ? new Date(item.reviewedAt).toLocaleString() : ''].filter(Boolean).join(' · '))}</div>
          </div>
        </div>`);
      verificationList.innerHTML = `<div class="contact-details" style="padding:6px 2px;">${escapeHtml(countsText || 'No counts')}</div>${rows.concat(rejectedRows).join('')}`;
    } catch (err) {
      verificationList.innerHTML = `<div class="empty-state"><p>${escapeHtml(err.message || 'Could not load verification evidence.')}</p></div>`;
    }
  }

  async function loadDiscoverySection() {
    await Promise.all([
      loadDiscoveryOverview(),
      loadCompanyRegistry(),
      loadVerificationEvidence(),
    ]);
  }

  async function loadJobAutomation() {
    try {
      const [feed, digest] = await Promise.all([
        jobAdminJson('/api/admin/job-feed/status'),
        jobAdminJson('/api/admin/job-digest/status').catch(() => null),
      ]);
      if (jobFeedStatusBadge) {
        jobFeedStatusBadge.textContent = `${feed.sources.enabled} sources · ${feed.jobs.total} jobs${feed.running ? ' · collecting…' : ''}`;
      }
      renderJobAutomationSummary(feed, digest);
      await loadReviewQueue();
      await loadDiscoverySection();
      if (typeof fetchJobs === 'function') fetchJobs();
    } catch (err) {
      if (jobFeedStatusBadge) jobFeedStatusBadge.textContent = 'Status error';
      setJobAutomationStatus(err.message || 'Could not load job automation status.', true);
    }
  }

  if (jobFeedRunBtn) {
    jobFeedRunBtn.addEventListener('click', async () => {
      const dryRun = Boolean(jobFeedDryRun?.checked);
      jobFeedRunBtn.disabled = true;
      setJobAutomationStatus(dryRun ? 'Starting collection dry-run in the background…' : 'Starting collection from public ATS boards in the background…');
      try {
        await jobAdminJson('/api/admin/job-feed/collect', {
          method: 'POST',
          body: JSON.stringify({ dryRun, sourceFilter: jobFeedSources?.value.trim() || '' }),
        });
        const job = await waitForAdminJob('collection', () => {
          setJobAutomationStatus('Collecting and verifying jobs in the background… this can take several minutes. You can keep this page open.');
        });
        const summary = job.result || {};
        if (summary.skipped) {
          setJobAutomationStatus('Collection skipped: another collection is already running.', true);
        } else if (job.ok) {
          const t = summary.totals || {};
          setJobAutomationStatus(`Collection ${dryRun ? 'dry run ' : ''}done: ${t.published || 0} published, ${t.queued || 0} queued, ${t.expired || 0} expired, ${t.sourcesFailed || 0} failed sources.`);
        } else {
          setJobAutomationStatus(job.error || summary.error || 'Collection failed.', true);
        }
        await loadJobAutomation();
      } catch (err) {
        setJobAutomationStatus(err.message || 'Collection failed.', true);
      } finally {
        jobFeedRunBtn.disabled = false;
      }
    });
  }

  if (jobFeedRefreshBtn) jobFeedRefreshBtn.addEventListener('click', () => { setJobAutomationStatus(''); loadJobAutomation(); });
  if (reviewQueueRefreshBtn) reviewQueueRefreshBtn.addEventListener('click', () => loadReviewQueue());

  if (pipelineRunBtn) {
    pipelineRunBtn.addEventListener('click', async () => {
      if (pipelineWatcherActive) return;
      pipelineRunBtn.disabled = true;
      setJobAutomationStatus('Starting full discovery + verification pipeline in the background…');
      try {
        await jobAdminJson('/api/admin/job-feed/pipeline/run', {
          method: 'POST',
          body: JSON.stringify({ dryRun: Boolean(jobFeedDryRun?.checked) }),
        });
        await watchPipelineJob();
      } catch (err) {
        if (err.status === 409 && err.payload?.running) {
          // Already running (another tab or an earlier click): just follow it.
          await watchPipelineJob();
          return;
        }
        setJobAutomationStatus(err.message || 'Pipeline run failed.', true);
        if (!pipelineWatcherActive) pipelineRunBtn.disabled = false;
      }
    });
  }

  if (discoveryRunBtn) {
    discoveryRunBtn.addEventListener('click', async () => {
      discoveryRunBtn.disabled = true;
      setJobAutomationStatus('Starting company discovery in the background…');
      try {
        await jobAdminJson('/api/admin/job-feed/discovery/run', {
          method: 'POST',
          body: JSON.stringify({ limit: 10 }),
        });
        const job = await waitForAdminJob('discovery', () => {
          setJobAutomationStatus('Checking seeded companies for verified career portals in the background…');
        });
        const summary = job.result || {};
        if (job.ok) {
          setJobAutomationStatus(`Discovery checked ${summary.attempted || 0} companies: ${summary.verified || 0} verified, ${summary.pending || 0} pending. Registry now ${summary.registry?.total || 0} companies (${summary.registry?.verified || 0} verified).`);
        } else {
          setJobAutomationStatus(job.error || 'Discovery failed.', true);
        }
        await loadDiscoverySection();
      } catch (err) {
        setJobAutomationStatus(err.message || 'Discovery failed.', true);
      } finally {
        discoveryRunBtn.disabled = false;
      }
    });
  }

  if (verificationRunBtn) {
    verificationRunBtn.addEventListener('click', async () => {
      verificationRunBtn.disabled = true;
      setJobAutomationStatus('Starting re-verification of published auto jobs…');
      try {
        await jobAdminJson('/api/admin/job-feed/verify', { method: 'POST', body: JSON.stringify({ limit: 40 }) });
        const job = await waitForAdminJob('verification', () => {
          setJobAutomationStatus('Re-verifying published auto jobs in the background…');
        });
        const result = job.result || {};
        if (job.ok) {
          setJobAutomationStatus(`Verification checked ${result.checked || 0}: ${result.verified || 0} verified, ${result.review || 0} moved to review, ${result.rejected || 0} rejected, ${result.expired || 0} expired.`);
        } else {
          setJobAutomationStatus(job.error || 'Verification run failed.', true);
        }
        await loadJobAutomation();
      } catch (err) {
        setJobAutomationStatus(err.message || 'Verification run failed.', true);
      } finally {
        verificationRunBtn.disabled = false;
      }
    });
  }

  if (companyRegistryRefreshBtn) companyRegistryRefreshBtn.addEventListener('click', () => loadCompanyRegistry());
  if (companySearch) {
    companySearch.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        loadCompanyRegistry();
      }
    });
  }

  if (companyAddBtn) {
    companyAddBtn.addEventListener('click', async () => {
      const companyName = companyAddName?.value.trim() || '';
      const officialWebsite = companyAddWebsite?.value.trim() || '';
      const careerPageUrl = companyAddCareerUrl?.value.trim() || '';
      if (!companyName) {
        setJobAutomationStatus('Company name is required.', true);
        companyAddName?.focus();
        return;
      }
      companyAddBtn.disabled = true;
      setJobAutomationStatus('Adding company and checking its career page…');
      try {
        const result = await jobAdminJson('/api/admin/job-feed/companies', {
          method: 'POST',
          body: JSON.stringify({
            companyName,
            officialWebsite,
            careerPageUrl,
            verify: Boolean(companyAddVerify?.checked),
          }),
        });
        const company = result.company || {};
        if (result.ok && company.verificationStatus === 'VERIFIED') {
          setJobAutomationStatus(`${company.companyName} added and verified. Its jobs will be collected on the next pipeline run.`);
        } else if (result.ok) {
          setJobAutomationStatus(`${company.companyName} added as ${company.verificationStatus || 'DISCOVERED'}. Add the correct career page URL and click Re-verify.`);
        } else {
          setJobAutomationStatus(result.error || 'Company could not be added.', true);
        }
        if (result.ok) {
          if (companyAddName) companyAddName.value = '';
          if (companyAddWebsite) companyAddWebsite.value = '';
          if (companyAddCareerUrl) companyAddCareerUrl.value = '';
          await loadCompanyRegistry();
          await loadDiscoveryOverview();
        }
      } catch (err) {
        setJobAutomationStatus(err.message || 'Could not add company.', true);
      } finally {
        companyAddBtn.disabled = false;
      }
    });
  }
  function renderCompanyImportResult(data, errorMessage = '') {
    if (!companyImportResult) return;
    companyImportResult.textContent = '';
    const addLine = (text, bold = false) => {
      const line = document.createElement('div');
      if (bold) {
        const strong = document.createElement('strong');
        strong.textContent = text;
        line.appendChild(strong);
      } else {
        line.textContent = text;
      }
      companyImportResult.appendChild(line);
      return line;
    };
    const skipped = Array.isArray(data?.skipped) ? data.skipped : [];
    if (errorMessage) {
      const line = addLine(errorMessage, true);
      line.style.color = '#b91c1c';
    }
    if (data?.ok) {
      const summary = addLine(
        `Imported ${data.imported || 0} new, updated ${data.updated || 0} · VERIFIED ${data.verified || 0} · Discovered ${data.unverified || 0}`,
        true,
      );
      summary.style.color = '#166534';
      addLine(`Source: ${data.source || 'text'} · ${data.candidatesFound || 0} companies found${data.duplicateRows ? ` · ${data.duplicateRows} duplicate row(s) merged` : ''}${data.notProcessed ? ` · ${data.notProcessed} beyond max rows not processed` : ''}${data.headerRow ? ` · header on row ${data.headerRow}` : ''}`);
      if (data.verifySkipped) {
        addLine(`Verification limit reached: ${data.verifySkipped} career URL(s) were saved as DISCOVERED without checking. Click Re-verify in the list or re-import with Verify.`);
      }
      if (data.skippedRowCount) {
        addLine(`${data.skippedRowCount} row(s) skipped (not a company name).`);
      }
    }
    for (const item of skipped.slice(0, 8)) {
      addLine(`Skipped row ${item.row}${item.sheet ? ` (${item.sheet})` : ''}: ${item.value || '(empty)'} — ${item.reason || 'skipped'}`);
    }
    const errors = Array.isArray(data?.errors) ? data.errors : [];
    for (const item of errors.slice(0, 8)) {
      addLine(`Could not save ${item.companyName || 'row'} (row ${item.row || '?'}): ${item.message || 'error'}`);
    }
  }

  if (companyImportFile) {
    companyImportFile.addEventListener('change', () => {
      const file = companyImportFile.files?.[0];
      if (companyImportStatus) companyImportStatus.textContent = file ? `Selected ${file.name} — click Import companies.` : '';
    });
  }

  if (companyImportBtn) {
    companyImportBtn.addEventListener('click', async () => {
      const googleSheetUrl = companyImportSheetUrl?.value.trim() || '';
      const file = companyImportFile?.files?.[0] || null;
      const text = companyImportText?.value.trim() || '';
      if (!googleSheetUrl && !file && !text) {
        renderCompanyImportResult(null, 'Paste a Google Sheet link, choose an Excel/CSV file, or paste rows first.');
        companyImportSheetUrl?.focus();
        return;
      }
      const verify = Boolean(companyImportVerify?.checked);
      const limit = Math.max(1, Math.min(1000, Number(companyImportLimit?.value) || 200));
      companyImportBtn.disabled = true;
      if (companyImportStatus) companyImportStatus.textContent = verify ? 'Importing companies and verifying career URLs…' : 'Importing companies…';
      renderCompanyImportResult(null);
      try {
        let result;
        if (file) {
          const form = new FormData();
          form.append('file', file);
          form.append('verify', String(verify));
          form.append('limit', String(limit));
          form.append('verifyLimit', String(Math.min(limit, 60)));
          result = await jobAdminJson('/api/admin/job-feed/companies/import', { method: 'POST', body: form });
        } else {
          result = await jobAdminJson('/api/admin/job-feed/companies/import', {
            method: 'POST',
            body: JSON.stringify({
              googleSheetUrl: file ? '' : googleSheetUrl,
              text: googleSheetUrl ? '' : text,
              verify,
              limit,
              verifyLimit: Math.min(limit, 60),
            }),
          });
        }
        renderCompanyImportResult(result);
        if (companyImportStatus) {
          companyImportStatus.textContent = result.ok
            ? `Done: ${result.verified || 0} verified, ${result.unverified || 0} need attention.`
            : (result.error || 'Import failed.');
        }
        if (result.ok) {
          if (companyImportSheetUrl) companyImportSheetUrl.value = '';
          if (companyImportText) companyImportText.value = '';
          if (companyImportFile) companyImportFile.value = '';
          await loadCompanyRegistry();
          await loadDiscoveryOverview();
        }
      } catch (err) {
        const payload = err.payload || {};
        renderCompanyImportResult(payload, err.message || 'Could not import companies.');
        if (companyImportStatus) companyImportStatus.textContent = err.message || 'Import failed.';
      } finally {
        companyImportBtn.disabled = false;
      }
    });
  }

  if (verificationRefreshBtn) verificationRefreshBtn.addEventListener('click', () => loadVerificationEvidence());
  if (verificationFilter) verificationFilter.addEventListener('change', () => loadVerificationEvidence());

  if (reviewQueueApproveAllBtn) {
    reviewQueueApproveAllBtn.addEventListener('click', async () => {
      const pendingText = reviewQueueCount?.textContent ? ` ${reviewQueueCount.textContent}` : '';
      if (!confirm(`Approve and publish ALL pending review jobs${pendingText}? They will appear in the public jobs list and job digests.`)) return;
      const originalLabel = reviewQueueApproveAllBtn.textContent;
      reviewQueueApproveAllBtn.disabled = true;
      reviewQueueApproveAllBtn.textContent = 'Approving…';
      setJobAutomationStatus('Approving all pending review jobs…');
      try {
        const result = await jobAdminJson('/api/admin/job-feed/review/approve-all', { method: 'POST', body: '{}' });
        const published = result.approved || 0;
        const already = result.alreadyPublished || 0;
        const failed = result.failed || 0;
        setJobAutomationStatus(`Approved ${published} pending job${published === 1 ? '' : 's'}${already ? `, ${already} already published` : ''}${failed ? `, ${failed} failed` : ''}.`, failed > 0);
        if (typeof showToast === 'function') showToast(`Approved ${published} job${published === 1 ? '' : 's'}${failed ? ` · ${failed} failed` : ''}.`, failed > 0);
        await loadJobAutomation();
      } catch (err) {
        setJobAutomationStatus(err.message || 'Could not approve all pending review jobs.', true);
      } finally {
        reviewQueueApproveAllBtn.disabled = false;
        reviewQueueApproveAllBtn.textContent = originalLabel;
      }
    });
  }

  if (jobDigestPreviewBtn) {
    jobDigestPreviewBtn.addEventListener('click', async () => {
      jobDigestPreviewBtn.disabled = true;
      setJobAutomationStatus('Building today\'s digest preview…');
      try {
        const summary = await jobAdminJson('/api/admin/job-digest/preview', { method: 'POST', body: '{}' });
        const results = Array.isArray(summary.results) ? summary.results : [];
        const lines = results.slice(0, 8).map((item) => {
          const matches = (item.topMatches || []).map((m) => `${m.score ?? '?'}% ${escapeHtml(m.role)} @ ${escapeHtml(m.company)}`).join('; ');
          return `<div>• ${escapeHtml(item.email)} — ${item.postedTodayCount || 0} jobs today, ${item.strongMatchCount || 0} strong matches${matches ? ` (${matches})` : ''}${item.alreadySent ? ' · already sent' : ''}</div>`;
        });
        setJobAutomationStatus(`Preview: ${summary.processed || 0} user${summary.processed === 1 ? '' : 's'}, threshold ${summary.threshold || 70}%, no emails sent.`);
        if (jobAutomationSummary) {
          jobAutomationSummary.insertAdjacentHTML('beforeend', `<div style="margin-top:10px;padding:10px;border:1px solid #e5e7eb;border-radius:8px;background:#fafafa;">${lines.join('') || 'No users to preview.'}</div>`);
        }
      } catch (err) {
        setJobAutomationStatus(err.message || 'Preview failed.', true);
      } finally {
        jobDigestPreviewBtn.disabled = false;
      }
    });
  }

  if (jobDigestSendBtn) {
    jobDigestSendBtn.addEventListener('click', async () => {
      const force = Boolean(jobDigestForce?.checked);
      if (!confirm(force ? 'Force resend today\'s digest to all users?' : 'Send today\'s digest emails now?')) return;
      jobDigestSendBtn.disabled = true;
      setJobAutomationStatus('Sending digest emails…');
      try {
        const summary = await jobAdminJson('/api/admin/job-digest/send', {
          method: 'POST',
          body: JSON.stringify({ force }),
        });
        setJobAutomationStatus(`Digest run: ${summary.sent || 0} sent, ${summary.skipped || 0} skipped, ${summary.failed || 0} failed${summary.dryRun ? ' (dry run)' : ''}.`, Boolean(summary.failed));
        await loadJobAutomation();
      } catch (err) {
        const payload = err.payload || {};
        if (payload.code === 'SMTP_NOT_CONFIGURED') {
          setJobAutomationStatus('SMTP is not configured. Add COMPANY_MAIL_PASS or GMAIL_USER + GMAIL_APP_PASS to .env, then restart the server.', true);
        } else {
          const failed = (payload.results || []).filter((r) => r.status === 'failed').map((r) => r.error).filter(Boolean);
          setJobAutomationStatus(`${err.message}${failed.length ? ` (${failed[0]})` : ''}`, true);
        }
      } finally {
        jobDigestSendBtn.disabled = false;
      }
    });
  }

  loadBilling();

  // ─── Toast ───
  function showToast(msg, isError = false) {
    toastMessage.textContent = msg;
    toastNotification.className = isError ? 'toast show error' : 'toast show';
    setTimeout(() => {
      toastNotification.className = 'toast hidden';
    }, 3000);
  }

  // ─── Helpers ───
  function escapeHtml(value) {
    return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // ─── Init ───
  fetchJobs();
});
