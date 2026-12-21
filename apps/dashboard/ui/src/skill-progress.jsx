import { useEffect, useState } from 'react'
import { HelpTip } from './widgets'

const STEPS = [['send', 'Sending the command to the Hub'], ['pending', 'Waiting for the target machine'], ['claimed', 'Reading the skill'], ['done', 'Preparing the view']]

// Real stages of the request (no byte count exists: the body arrives in one piece).
export function SkillProgress({ stage, steps = STEPS }) {
  const [secs, setSecs] = useState(0)
  useEffect(() => {
    const t0 = Date.now()
    const t = setInterval(() => setSecs(Math.floor((Date.now() - t0) / 1000)), 500)
    return () => clearInterval(t)
  }, [])
  const at = Math.max(0, steps.findIndex((x) => x[0] === stage))
  return (
    <div className="skill-progress" role="status" aria-live="polite">
      <div className="bar"><span style={{ width: ((at + 1) / steps.length) * 100 + '%' }} /></div>
      <ol>
        {steps.map((x, i) => <li key={x[0]} className={i < at ? 'done' : i === at ? 'now' : ''}>{x[1]}{i === at ? ' … ' + secs + ' dtk' : ''}</li>)}
      </ol>
      {secs >= 8 ? <HelpTip label="About this section" text={'The target machine is slow to answer. Make sure skill management is enabled there.'} /> : null}
      <div className="md-skeleton"><i /><i /><i /><i /></div>
    </div>
  )
}

export function FailedLoad({ children, onRetry }) {
  return (
    <div className="load-fail" role="alert">
      <p className="note err">{children}</p>
      {onRetry ? <button type="button" className="ghost" onClick={onRetry}>Reload</button> : null}
    </div>
  )
}
