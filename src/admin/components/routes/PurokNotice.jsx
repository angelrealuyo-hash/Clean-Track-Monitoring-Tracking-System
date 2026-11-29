import { Info } from 'lucide-react'

// A purok may be served by more than one route. This is only a reminder,
// never a block: the office decides how routes cover the puroks.
export default function PurokNotice({ route, purok }) {
  if (!route) return null
  return (
    <div className="ct-alert" role="status">
      <Info size={16} />
      <span>
        {purok} also has pickup points on <strong>{route.name}</strong>. That is allowed; make sure residents know which truck serves their street.
      </span>
    </div>
  )
}
