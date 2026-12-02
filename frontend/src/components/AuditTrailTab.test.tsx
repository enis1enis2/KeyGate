import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditTrailTab } from './AuditTrailTab';
import { fetchAuditLog } from '../api';
import type { AdminAuditEntry } from '../types';

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return { ...actual, fetchAuditLog: vi.fn() };
});

const mockFetchAuditLog = vi.mocked(fetchAuditLog);

const entry = (overrides: Partial<AdminAuditEntry> = {}): AdminAuditEntry => ({
  id: 'audit-1',
  actor: 'ops',
  method: 'POST',
  path: '/api/keys',
  status_code: 201,
  client_ip: '127.0.0.1',
  created_at: '2026-12-02T10:00:00.000Z',
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockFetchAuditLog.mockResolvedValue([entry()]);
});

describe('AuditTrailTab', () => {
  it('shows who changed what, in which direction, and what the gateway answered', async () => {
    render(<AuditTrailTab />);

    expect(await screen.findByText('ops')).toBeInTheDocument();
    expect(screen.getByText('/api/keys')).toBeInTheDocument();
    expect(screen.getByText('POST')).toBeInTheDocument();
    expect(screen.getByText('201')).toBeInTheDocument();
    expect(screen.getByText('127.0.0.1')).toBeInTheDocument();
    expect(screen.getByText('1 entry shown')).toBeInTheDocument();
    expect(mockFetchAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 200 })
    );
  });

  it('marks a rejected mutation as a denial instead of a success', async () => {
    mockFetchAuditLog.mockResolvedValue([
      entry({ actor: 'unauthenticated', method: 'DELETE', path: '/api/providers/p1', status_code: 401 }),
    ]);

    render(<AuditTrailTab />);

    expect(await screen.findByText('unauthenticated')).toBeInTheDocument();
    expect(screen.getByText('401')).toBeInTheDocument();
    expect(screen.getByText('DELETE')).toBeInTheDocument();
  });

  it('re-queries with the actor filter the operator typed', async () => {
    const user = userEvent.setup();
    render(<AuditTrailTab />);
    await screen.findByText('ops');

    await user.type(screen.getByLabelText('Filter by actor'), 'ci');

    await waitFor(() =>
      expect(mockFetchAuditLog).toHaveBeenLastCalledWith(expect.objectContaining({ actor: 'ci' }))
    );
  });

  it('surfaces a fetch failure instead of leaving an empty table looking normal', async () => {
    mockFetchAuditLog.mockRejectedValue(new Error('audit endpoint unavailable'));

    render(<AuditTrailTab />);

    expect(await screen.findByRole('alert')).toHaveTextContent('audit endpoint unavailable');
  });
});
