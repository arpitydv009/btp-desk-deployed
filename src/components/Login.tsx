import { useState } from 'react';
import type { FormEvent } from 'react';
import { supabase } from '../lib/supabase';

export default function Login() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const { error: err } = await supabase.auth.signInWithPassword({ email, password });
    if (err) setError(err.message);
    setBusy(false);
  }

  return (
    <div className="stage login">
      <form className="main" onSubmit={onSubmit}>
        <div className="brand">
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
            <path d="M7 0 14 7 7 14 0 7Z" fill="currentColor" />
          </svg>
          <span>BTP DESK</span>
        </div>
        <div className="field">
          <label htmlFor="email" className="label">EMAIL</label>
          <input id="email" type="email" autoComplete="username" className="plain" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </div>
        <div className="field">
          <label htmlFor="password" className="label">PASSWORD</label>
          <input id="password" type="password" autoComplete="current-password" className="plain" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </div>
        {error && <div className="notice" role="alert">{error}</div>}
        <button className="save" type="submit" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
      </form>
    </div>
  );
}
