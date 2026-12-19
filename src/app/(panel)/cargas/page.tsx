export const dynamic = 'force-dynamic';

import { SectionCard } from '@/components/ui/SectionCard';
import ComprobantesClient from '@/components/ComprobantesClient';
import CargasPorCanal from '@/components/CargasPorCanal';
import { getSessionAgent } from '@/lib/current-agent';
import { requireFeaturePage } from '@/lib/plan-guard';

export default async function CargasPage() {
  // Caja no entra en todos los planes: fuera del plan, 404 real (no "es Premium").
  await requireFeaturePage('caja');

  const session = await getSessionAgent();
  // Solo admin/agent pueden eliminar comprobantes y ver el resumen por canal (el endpoint
  // del resumen lo vuelve a chequear).
  const canDelete = session?.role === 'admin' || session?.role === 'agent';

  return (
    <div className="space-y-8">
      <SectionCard title="Cargas" description="Revisá y verificá las cargas que los operadores envían desde las conversaciones.">
        {canDelete && <CargasPorCanal />}
        <ComprobantesClient tipo="carga" canDelete={canDelete} />
      </SectionCard>
    </div>
  );
}
