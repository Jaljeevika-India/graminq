import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, getToken, setToken, setUnauthorizedHandler } from './api';
import type { User } from './types';

interface AuthCtx {
  user: User | null;
  loading: boolean;
  offline: string | null;          // the server did not answer: the session is kept, reload later
  login: (email: string, password: string) => Promise<void>;
  register: (email: string, password: string, fullName: string, role: string) => Promise<void>;
  logout: () => void;
  can: (...roles: User['role'][]) => boolean;
}

const Ctx = createContext<AuthCtx>(null as unknown as AuthCtx);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [offline, setOffline] = useState<string | null>(null);

  const logout = useCallback(() => { setToken(null); setUser(null); }, []);

  useEffect(() => {
    setUnauthorizedHandler(logout);
    if (!getToken()) { setLoading(false); return; }
    // Only a 401 ends the session. A server or database that is briefly down (503, network) must not
    // sign everyone out: retry a little, then say so and keep the session for a reload.
    let stop = false;
    (async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          const u = await api<User>('/auth/me');
          if (!stop) { setUser(u); setOffline(null); }
          break;
        } catch (e: any) {
          if (e?.status === 401) { setToken(null); break; }
          if (attempt >= 2) { if (!stop) setOffline(e?.message || 'The server did not answer'); break; }
          await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
        }
      }
      if (!stop) setLoading(false);
    })();
    return () => { stop = true; };
  }, [logout]);

  const login = async (email: string, password: string) => {
    const r = await api<{ token: string; user: User }>('/auth/login', { method: 'POST', json: { email, password } });
    setToken(r.token);
    setUser(r.user);
  };

  const register = async (email: string, password: string, fullName: string, role: string) => {
    const r = await api<{ token: string; user: User }>('/auth/register', {
      method: 'POST',
      json: { email, password, full_name: fullName, role },
    });
    setToken(r.token);
    setUser(r.user);
  };

  const can = (...roles: User['role'][]) => !!user && roles.includes(user.role);

  return <Ctx.Provider value={{ user, loading, offline, login, register, logout, can }}>{children}</Ctx.Provider>;
}

export const useAuth = () => useContext(Ctx);
