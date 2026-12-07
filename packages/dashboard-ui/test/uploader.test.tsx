import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/api';
import { Uploader } from '../src/components/Documents';

const DUMP = `CREATE TABLE users (id int, name text, password_hash text);
INSERT INTO users VALUES (1, 'Ada', 'x'), (2, 'Grace', 'y');
CREATE TABLE sessions (id text);
INSERT INTO sessions VALUES ('s1');`;

function drop(name: string, content: string) {
  const input = document.querySelector('input[type=file]')!;
  fireEvent.change(input, { target: { files: [new File([content], name)] } });
}

describe('Uploader with a SQL dump', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  const setup = () => {
    const send = vi.spyOn(api, 'sendContent').mockResolvedValue({
      docId: '3f2b8c1e-8d4a-4f6b-9c2d-1a2b3c4d5e6f',
      fileName: 'shop.sql',
      chunkCount: 1,
      createdAt: '2026-12-04T00:00:00.000Z',
    });
    const onUploaded = vi.fn();
    render(<Uploader maxBytes={1024 * 1024} accepted={['.sql']} onUploaded={onUploaded} />);
    return { send, onUploaded };
  };

  it('asks which tables and columns to index and sends only those', async () => {
    const { send, onUploaded } = setup();
    drop('shop.sql', DUMP);

    await screen.findByText('Choose tables');
    const box = (name: string | RegExp, n = 0) =>
      screen.getAllByRole<HTMLInputElement>('checkbox', { name })[n]!;
    expect(box(/sessions/).checked).toBe(false);
    expect(box('password_hash').checked).toBe(false);
    expect(box('name').checked).toBe(true);
    expect(send).not.toHaveBeenCalled();

    fireEvent.click(box('id'));
    fireEvent.click(screen.getByRole('button', { name: 'Index 2 rows' }));

    await waitFor(() => expect(onUploaded).toHaveBeenCalled());
    expect(send.mock.calls[0]![0]).toEqual({
      kind: 'table',
      fileName: 'shop.sql',
      sheets: [{ name: 'users', columns: ['name'], rows: [['Ada'], ['Grace']] }],
    });
  });

  it('sends nothing when the choice is cancelled', async () => {
    const { send } = setup();
    drop('shop.sql', DUMP);
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await screen.findByText('Cancelled');
    expect(send).not.toHaveBeenCalled();
  });
});
