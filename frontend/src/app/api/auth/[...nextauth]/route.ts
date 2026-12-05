import { handlers } from '@/auth';

export const { GET, POST } = handlers;

// Sign-in calls the scheduler API, which may be waking from a free-tier sleep.
export const maxDuration = 60;
