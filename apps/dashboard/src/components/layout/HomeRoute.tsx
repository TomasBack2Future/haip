import type { ReactNode } from 'react';
import { Navigate } from 'react-router-dom';
import { useProperty } from '../../context/PropertyContext';

/** Home page, or the property's configured staff landing page (settings.staffHome) when it has one. */
export default function HomeRoute({ children }: { children: ReactNode }) {
  const { propertyId, properties } = useProperty();
  const home = properties.find((p) => p.id === propertyId)?.settings?.staffHome;
  if (!home || !propertyId) return <>{children}</>;
  return <Navigate replace to={`${home}${home.includes('?') ? '&' : '?'}propertyId=${encodeURIComponent(propertyId)}`} />;
}
