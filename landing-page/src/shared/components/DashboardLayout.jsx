import React, { useState, useEffect } from 'react';
import { Outlet } from 'react-router-dom';
import TopNav from './TopNav';
import Sidebar from './Sidebar';
import MobileNav from './MobileNav';
import { useAuth } from '../../features/auth/auth';
import { candidateStore, profileStore, digestStore } from '../../lib/api';

export default function DashboardLayout() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const { user } = useAuth();

  // Signing in is the natural sync point: the profile already in storage is
  // pushed to the candidate database so admins see every student, not only
  // the ones who happen to open the Profile page after registering.
  useEffect(() => {
    const profile = profileStore.get();
    const email = profile?.email || user?.email || user?.gmailEmail;
    if (!email) return;
    candidateStore.syncProfile({ ...(profile || {}), email }).catch(() => {});
  }, [user?.id, user?.email]);

  // Keep the server-side digest profile/resume in step with the signed-in
  // account so the daily email is personalised by the latest evidence.
  useEffect(() => {
    if (!user?.id || String(user.id).startsWith('demo')) return undefined;
    const token = localStorage.getItem('hamzooh_token') || localStorage.getItem('hamzo_token') || localStorage.getItem('mailmind_token');
    if (!token || token === 'demo_token') return undefined;
    let timer = null;
    let cancelled = false;
    const scheduleSync = (delay = 1200) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (cancelled) return;
        digestStore.sync().catch(() => {});
      }, delay);
    };
    scheduleSync(700);
    const onProfileUpdated = () => scheduleSync(1200);
    const onResumesUpdated = () => scheduleSync(1200);
    window.addEventListener('profile_updated', onProfileUpdated);
    window.addEventListener('resumes_updated', onResumesUpdated);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      window.removeEventListener('profile_updated', onProfileUpdated);
      window.removeEventListener('resumes_updated', onResumesUpdated);
    };
  }, [user?.id, user?.email]);

  return (
    <div className="dash-layout">
      <TopNav onMenu={() => setSidebarOpen(true)} />
      <Sidebar open={sidebarOpen} onClose={() => setSidebarOpen(false)} />
      <main className="dash-main">
        <Outlet />
      </main>
      <MobileNav />
    </div>
  );
}
