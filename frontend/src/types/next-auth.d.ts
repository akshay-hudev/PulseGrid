import type { DefaultSession } from 'next-auth';

declare module 'next-auth' {
  interface Session {
    user: DefaultSession['user'] & { id: string; isDemo: boolean };
  }

  interface User {
    isDemo?: boolean;
  }
}

declare module 'next-auth/jwt' {
  interface JWT {
    pulsegridUserId?: string;
    isDemo?: boolean;
  }
}
