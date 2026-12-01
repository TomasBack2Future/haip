import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import HomeRoute from './HomeRoute';

const state = vi.hoisted(() => ({ propertyId: 'demo', properties: [] as Array<{ id: string; name: string; code: string; settings?: Record<string, unknown> }> }));
vi.mock('../../context/PropertyContext', () => ({ useProperty: () => state }));

function renderHome() {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route path="/" element={<HomeRoute><p>Dashboard page</p></HomeRoute>} />
        <Route path="/rooms" element={<p>Rooms page</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('HomeRoute', () => {
  it("lands on the property's staff home page", () => {
    state.properties = [{ id: 'demo', name: 'Agora Hotel', code: 'AGSD', settings: { staffHome: '/rooms' } }];
    renderHome();
    expect(screen.getByText('Rooms page')).toBeInTheDocument();
  });

  it('shows the dashboard for a property without one', () => {
    state.properties = [{ id: 'demo', name: 'Agora Resort Hotel', code: 'AGORA' }];
    renderHome();
    expect(screen.getByText('Dashboard page')).toBeInTheDocument();
  });
});
