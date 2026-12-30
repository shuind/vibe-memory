interface SwitchProps {
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  label: string
}

/** A native button keeps keyboard activation and makes the entire visible label clickable. */
export function Switch({ checked, onChange, disabled, label }: SwitchProps) {
  return <>
    <style>{styles}</style>
    <button type="button" role="switch" className="dsh-mem-toggle" aria-label={label} aria-checked={checked}
      disabled={disabled} onClick={() => onChange(!checked)}>
      <span aria-hidden="true" />{label}
    </button>
  </>
}

const styles = `
button.dsh-mem-toggle { display: inline-flex; align-items: center; gap: 7px; min-height: 26px; padding: 0; border: 0; border-radius: 6px; background: transparent; color: inherit; font: inherit; line-height: 1.4; cursor: pointer; text-align: start; }
button.dsh-mem-toggle > span { display: block; position: relative; flex: none; width: 32px; height: 18px; border-radius: 999px; background: var(--dsw-alias-border-l3, #858b96); transition: background .15s; }
button.dsh-mem-toggle > span::after { content: ""; position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%; background: #fff; box-shadow: 0 1px 3px #0003; transition: transform .15s; }
button.dsh-mem-toggle[aria-checked=true] > span { background: var(--dsw-alias-state-success-primary, #16835c); }
button.dsh-mem-toggle[aria-checked=true] > span::after { transform: translateX(14px); }
button.dsh-mem-toggle:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
button.dsh-mem-toggle:disabled { opacity: .5; cursor: default; }
@media (prefers-reduced-motion: reduce) { button.dsh-mem-toggle > span, button.dsh-mem-toggle > span::after { transition: none; } }
`
