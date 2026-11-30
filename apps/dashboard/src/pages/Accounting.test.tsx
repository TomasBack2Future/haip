import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Accounting from './Accounting';

vi.mock('../context/PropertyContext', () => ({
  useProperty: () => ({
    propertyId: 'prop-1',
    currencyCode: 'USD',
    properties: [{ id: 'prop-1', name: 'Test property' }],
  }),
}));

vi.mock('../lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));

import { api } from '../lib/api';

describe('Accounting CSV exports', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.get).mockResolvedValue({ data: [] });
    URL.createObjectURL = vi.fn(() => 'blob:export');
    URL.revokeObjectURL = vi.fn();
  });

  it('downloads through the authenticated API client instead of a bare link', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <MemoryRouter initialEntries={['/accounting']}>
        <QueryClientProvider client={queryClient}>
          <Routes>
            <Route path="/accounting/*" element={<Accounting />} />
          </Routes>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const button = await screen.findByRole('button', { name: /Revenue Journal/ });
    expect(button.closest('a')).toBeNull();
    vi.mocked(api.get).mockResolvedValueOnce({ data: new Blob(['a,b\n']) });
    fireEvent.click(button);

    await waitFor(() =>
      expect(api.get).toHaveBeenCalledWith('/v1/accounting-export/revenue-journal.csv', {
        params: { propertyId: 'prop-1', date: expect.any(String) },
        responseType: 'blob',
      }),
    );
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalled());
  });
});
