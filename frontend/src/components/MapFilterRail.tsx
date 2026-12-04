/**
 * The left rail.
 *
 * The map is the subject of the screen, so the controls sit down the side
 * of it rather than above it. The rail holds only what changes what the
 * map draws:
 *
 *   - the policy under test, and
 *   - the two switches that decide how much of the cluster is on screen.
 *
 * There is no prose here. The workload is chosen in the header, where the
 * control already is, so repeating it down the rail would say the same
 * thing twice. The legend lives under the map, because it belongs to the
 * drawing rather than to the controls.
 *
 * The two switches are deliberately different:
 *
 *   - **Emphasise** dims the parts of the map that are not part of the
 *     conflict. They stay on screen and stay readable, so the viewer keeps
 *     the shape of the cluster around the story.
 *   - **Idle locks** brings in the locks nobody is waiting for, which are
 *     out of the way by default because they are context rather than
 *     conflict.
 */

import { POLICY_HINTS, policyShortName } from '../format'
import type { Policy } from '../types'

interface Props {
  policies: Policy[]
  policy: string
  onPolicyChange: (policy: Policy) => void
  /** Dim the parts of the map that are not part of the conflict. */
  emphasis: boolean
  onEmphasisChange: (emphasis: boolean) => void
  /** Show the locks that nobody is waiting for. */
  showIdle: boolean
  onShowIdleChange: (showIdle: boolean) => void
}

/**
 * One of the two display switches.
 *
 * The switch is a button rather than a native checkbox, because the policy
 * options above already use a custom control and the two ought to look like
 * they belong to the same rail. The state is still announced: the button
 * carries `role="switch"` and `aria-checked`, so a screen reader says
 * "on" or "off" the same way it would for the checkbox it replaces.
 */
interface RailSwitchProps {
  label: string
  checked: boolean
  onChange: (checked: boolean) => void
}

function RailSwitch({ label, checked, onChange }: RailSwitchProps) {
  return (
    <div className="rail-check">
      <button
        className={checked ? 'rail-switch rail-switch-on' : 'rail-switch'}
        role="switch"
        aria-checked={checked}
        aria-label={label}
        onClick={() => onChange(!checked)}
      >
        <span className="rail-switch-track" aria-hidden="true">
          <span className="rail-switch-knob" />
        </span>
      </button>
      <span className="rail-check-text">{label}</span>
    </div>
  )
}

export function MapFilterRail({
  policies,
  policy,
  onPolicyChange,
  emphasis,
  onEmphasisChange,
  showIdle,
  onShowIdleChange,
}: Props) {
  return (
    <>
      <section className="rail-block">
        <h2 className="rail-title">Policy</h2>
        <div className="rail-list" role="radiogroup" aria-label="Lock policy">
          {policies.map((item) => (
            <button
              key={item}
              className={policy === item ? 'rail-option active' : 'rail-option'}
              onClick={() => onPolicyChange(item)}
              role="radio"
              aria-checked={policy === item}
              title={POLICY_HINTS[item]}
              data-policy={item}
            >
              <span
                className={
                  policy === item
                    ? 'rail-dot rail-dot-active'
                    : 'rail-dot'
                }
                aria-hidden="true"
              />
              {policyShortName(item)}
            </button>
          ))}
        </div>
      </section>

      <section className="rail-block">
        <h2 className="rail-title">Show</h2>
        <div className="rail-list">
          <RailSwitch
            label="Emphasise the conflict"
            checked={emphasis}
            onChange={onEmphasisChange}
          />

          <RailSwitch
            label="Idle locks"
            checked={showIdle}
            onChange={onShowIdleChange}
          />
        </div>
      </section>
    </>
  )
}
