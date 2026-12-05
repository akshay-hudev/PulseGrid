import type { Metadata } from 'next';
import { DM_Sans, Space_Grotesk } from 'next/font/google';
import './globals.css';

const body = DM_Sans({ variable: '--font-body', subsets: ['latin'] });
const heading = Space_Grotesk({ variable: '--font-heading', subsets: ['latin'] });

export const metadata: Metadata = {
  title: 'PulseGrid · Email scheduling with per-sender rate limits',
  description:
    'Schedule email batches that respect a rolling hourly cap per sender, survive worker crashes and Redis data loss, and never duplicate on retry.',
};

export default function RootLayout({ children }: LayoutProps<'/'>) {
  return (
    <html lang="en" className={`${body.variable} ${heading.variable}`}>
      <body>{children}</body>
    </html>
  );
}
