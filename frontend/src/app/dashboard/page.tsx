import { auth } from '@/auth';
import { PulseDashboard } from '@/components/dashboard/pulse-dashboard';
import type { Metadata } from 'next';
import { redirect } from 'next/navigation';

export const metadata: Metadata = { title: 'Dashboard · PulseGrid' };

export default async function DashboardPage() {
  const session = await auth();
  if (!session?.user) redirect('/login');

  return (
    <PulseDashboard
      user={{
        name: session.user.name ?? 'Signed-in user',
        email: session.user.email ?? '',
        image: session.user.image ?? null,
        isDemo: session.user.isDemo,
      }}
      demoMaxRecipients={Number(process.env.DEMO_MAX_RECIPIENTS ?? 25)}
    />
  );
}
