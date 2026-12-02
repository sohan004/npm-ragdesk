import { useState, type FormEvent } from 'react';
import { auth } from '../api';
import { Button, ErrorNote } from './ui';

export function Login({ onLogin, error }: { onLogin: () => void; error?: string }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');

  const submit = (e: FormEvent) => {
    e.preventDefault();
    auth.set(username, password);
    setPassword('');
    onLogin();
  };

  return (
    <main className="flex min-h-screen items-center justify-center p-4">
      <form
        onSubmit={submit}
        className="w-full max-w-sm space-y-4 rounded-xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900"
      >
        <div>
          <h1 className="text-lg font-semibold">Chatbot admin</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">Sign in to manage documents.</p>
        </div>
        {error && <ErrorNote>{error}</ErrorNote>}
        <label className="block text-sm">
          <span className="mb-1 block font-medium">Username</span>
          <input
            className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 dark:border-slate-700 dark:bg-slate-800"
            autoComplete="username"
            required
            value={username}
            onChange={(e) => setUsername(e.target.value)}
          />
        </label>
        <label className="block text-sm">
          <span className="mb-1 block font-medium">Password</span>
          <input
            type="password"
            className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 dark:border-slate-700 dark:bg-slate-800"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        <Button type="submit" variant="primary" className="w-full py-2">
          Sign in
        </Button>
      </form>
    </main>
  );
}
