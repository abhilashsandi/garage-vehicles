'use client';
// Owned by the vehicles team. The website draws it with the same Tailwind tokens as every core component.
export function VinCard({ props }: { props: Record<string, unknown> }) {
  const vin = String(props.vin ?? '');
  const title = [props.year, props.make, props.model].filter(Boolean).join(' ');
  return (
    <figure className="rounded-sm border border-line bg-surface p-md" aria-label={`Vehicle ${title || vin}`}>
      <figcaption className="text-sm text-muted">{title || 'Vehicle identification number'}</figcaption>
      <p className="mt-1 inline-block rounded-sm border-2 border-ink bg-blush px-md py-1 font-mono text-lg tracking-widest" aria-label={`VIN ${vin.split('').join(' ')}`}>{vin}</p>
    </figure>
  );
}
