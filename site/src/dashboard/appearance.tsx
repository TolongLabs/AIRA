import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Check } from 'lucide-react'
import { Button, Toggle } from '@/components/ui'
import { toast } from '@/lib/hooks'
import { FormSelect } from './form-select'
import {
  APPEARANCE_DEFAULT,
  FINISHES,
  PALETTES,
  type AppearanceChoice,
  finishOf,
  normalizeAppearance,
  paletteOf,
  paletteStyle,
  sameAppearance
} from './appearance-materials'
import './appearance.css'
import './appearance-textures.css'
import './appearance-theme.css'

export const APPEARANCE_KEY = 'aira-appearance'
const PREVIEW_EVENT = 'aira:appearance-preview'
const APPEARANCE_EVENT = 'aira:appearance-change'

export function readStoredAppearance(): AppearanceChoice {
  try {
    return normalizeAppearance(localStorage.getItem(APPEARANCE_KEY))
  } catch {
    return APPEARANCE_DEFAULT
  }
}

function storeAppearance(value: AppearanceChoice): boolean {
  try {
    localStorage.setItem(APPEARANCE_KEY, JSON.stringify(value))
    window.dispatchEvent(new CustomEvent(APPEARANCE_EVENT, { detail: value }))
    return true
  } catch {
    return false
  }
}

function useStoredAppearance(): readonly [AppearanceChoice, (value: AppearanceChoice) => void] {
  const [saved, setSaved] = useState<AppearanceChoice>(() => readStoredAppearance())
  useEffect(() => {
    function onStorage(event: StorageEvent) {
      if (event.key === null || event.key === APPEARANCE_KEY) setSaved(normalizeAppearance(event.newValue))
    }
    function onLocal(event: Event) {
      setSaved(normalizeAppearance((event as CustomEvent).detail))
    }
    window.addEventListener('storage', onStorage)
    window.addEventListener(APPEARANCE_EVENT, onLocal)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener(APPEARANCE_EVENT, onLocal)
    }
  }, [])
  return [saved, setSaved] as const
}

export function Backdrop() {
  useEffect(() => {
    function sync() {
      for (const key of ['glow', 'surfaces']) {
        try {
          document.documentElement.dataset[key] = localStorage.getItem('aira-' + key) ?? ''
        } catch {}
      }
    }
    sync()
    addEventListener('storage', sync)
    addEventListener('aira:display', sync)
    return () => {
      removeEventListener('storage', sync)
      removeEventListener('aira:display', sync)
    }
  }, [])
  const [saved] = useStoredAppearance()
  const [preview, setPreview] = useState<AppearanceChoice | null>(null)
  useEffect(() => {
    const handle = (event: Event) => {
      const value = (event as CustomEvent).detail
      setPreview(value == null ? null : normalizeAppearance(value))
    }
    window.addEventListener(PREVIEW_EVENT, handle)
    return () => window.removeEventListener(PREVIEW_EVENT, handle)
  }, [])
  const glow = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const surface = glow.current
    if (!surface) return
    const allowed = matchMedia(
      '(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference) and (forced-colors: none)'
    )
    let frame = 0
    let x = 0,
      y = 0,
      wakeX = 0,
      wakeY = 0,
      targetX = 0,
      targetY = 0,
      previous = 0
    function tick(now: number) {
      if (!surface) return
      const dt = Math.min(48, now - previous)
      previous = now
      const mix = 1 - Math.exp(-dt / 60)
      x += (targetX - x) * mix
      y += (targetY - y) * mix
      const wakeMix = 1 - Math.exp(-dt / 125)
      wakeX += (x - wakeX) * wakeMix
      wakeY += (y - wakeY) * wakeMix
      const lag = Math.hypot(wakeX - x, wakeY - y)
      const reach = lag > 72 ? 72 / lag : 1
      surface.style.setProperty('--glow-head', `${x.toFixed(2)}px ${y.toFixed(2)}px`)
      surface.style.setProperty(
        '--glow-wake',
        `${(x + (wakeX - x) * reach).toFixed(2)}px ${(y + (wakeY - y) * reach).toFixed(2)}px`
      )
      frame = Math.hypot(targetX - x, targetY - y) > 0.25 || lag > 0.25 ? requestAnimationFrame(tick) : 0
    }
    function move(event: PointerEvent) {
      if (
        document.documentElement.dataset.glow === 'off' ||
        !allowed.matches ||
        event.pointerType !== 'mouse' ||
        !surface
      )
        return
      targetX = event.clientX
      targetY = event.clientY
      if (!surface.dataset.visible) {
        x = wakeX = targetX
        y = wakeY = targetY
        surface.style.setProperty('--glow-head', `${x}px ${y}px`)
        surface.style.setProperty('--glow-wake', `${x}px ${y}px`)
        surface.dataset.visible = 'true'
      }
      if (!frame) {
        previous = performance.now()
        frame = requestAnimationFrame(tick)
      }
    }
    function hide() {
      cancelAnimationFrame(frame)
      frame = 0
      if (surface) delete surface.dataset.visible
    }
    window.addEventListener('pointermove', move, { passive: true })
    window.addEventListener('blur', hide)
    document.documentElement.addEventListener('pointerleave', hide)
    allowed.addEventListener('change', hide)
    return () => {
      hide()
      window.removeEventListener('pointermove', move)
      window.removeEventListener('blur', hide)
      document.documentElement.removeEventListener('pointerleave', hide)
      allowed.removeEventListener('change', hide)
    }
  }, [])
  const current = preview ?? saved
  const palette = paletteOf(current.palette)
  const glassProfile = finishOf(current.finish).glass

  useLayoutEffect(() => {
    const root = document.documentElement
    root.dataset.glassProfile = glassProfile
    return () => {
      delete root.dataset.glassProfile
    }
  }, [glassProfile])

  // Keep portals and the shell in the same palette as the live backdrop.
  useLayoutEffect(() => {
    if (palette.value === 'aira') return
    const root = document.documentElement
    const forced = matchMedia('(forced-colors: active)')
    const reset = () => {
      delete root.dataset.appearancePalette
      root.style.removeProperty('--palette-tone')
      root.style.removeProperty('--palette-highlight')
    }
    const sync = () => {
      if (forced.matches) return reset()
      root.dataset.appearancePalette = palette.value
      root.style.setProperty('--palette-tone', palette.stops[2])
      root.style.setProperty('--palette-highlight', palette.stops[3])
    }
    sync()
    forced.addEventListener('change', sync)
    return () => {
      forced.removeEventListener('change', sync)
      reset()
    }
  }, [palette])

  return (
    <div
      className={'dashboard-backdrop appearance-material dashboard-backdrop--' + current.finish}
      data-palette={current.palette}
      data-finish={current.finish}
      style={paletteStyle(palette)}
      aria-hidden="true"
    >
      <span ref={glow} className="dashboard-cursor-glow" />
    </div>
  )
}

export default function Appearance() {
  const [saved, setSaved] = useStoredAppearance()
  const [preview, setPreview] = useState<AppearanceChoice>(() => readStoredAppearance())
  const [notice, setNotice] = useState('')
  const lastSaved = useRef(saved)
  const lastControl = useRef<'palette' | 'texture'>('palette')
  const pendingFocus = useRef(false)
  const dirty = !sameAppearance(preview, saved)
  const selectedPalette = paletteOf(preview.palette)

  useEffect(() => {
    const previous = lastSaved.current
    lastSaved.current = saved
    setPreview((current) => (sameAppearance(current, previous) ? saved : current))
  }, [saved])

  useEffect(() => {
    window.dispatchEvent(new CustomEvent(PREVIEW_EVENT, { detail: preview }))
    return () => {
      window.dispatchEvent(new CustomEvent(PREVIEW_EVENT, { detail: null }))
    }
  }, [preview])

  const choices = useRef<HTMLFieldSetElement>(null)
  const actions = useRef<HTMLDivElement>(null)

  // Selecting a palette can mount the sticky action bar below the focused radio.
  // If it covers the card, keep the selected card and its focus ring in view.
  useLayoutEffect(() => {
    const active = document.activeElement
    const bar = actions.current?.getBoundingClientRect()
    if (!dirty || !active || !bar || !choices.current?.contains(active)) return
    const bounds = active.getBoundingClientRect()
    if (bounds.bottom + 4 > bar.top && bounds.top < bar.bottom) {
      active.scrollIntoView({ block: 'center', inline: 'nearest' })
    }
  }, [dirty, preview])

  const focusChoice = useCallback((value: AppearanceChoice) => {
    if (lastControl.current === 'texture') {
      document.getElementById('appearance-texture')?.focus()
    } else {
      choices.current?.querySelector<HTMLInputElement>(`input[value="${value.palette}"]`)?.focus()
    }
  }, [])

  // A second tab can apply this exact draft while one of the pending actions has focus.
  // Move focus back to a choice when that save removes the action bar.
  useEffect(() => {
    if (!dirty && pendingFocus.current) {
      pendingFocus.current = false
      focusChoice(preview)
    }
  }, [dirty, preview, focusChoice])

  function apply() {
    if (!dirty) return
    if (storeAppearance(preview)) {
      focusChoice(preview)
      setSaved(preview)
      setNotice('')
      toast('Background applied.')
    } else {
      setNotice('Browser storage is unavailable. The preview applies to this view only.')
    }
  }

  return (
    <section className="appearance">
      <div className="dashboard-pane appearance-preview">
        <div className="appearance-row">
          <h2 className="dashboard-pane-title">Live Preview</h2>
          <span className="appearance-badge">{dirty ? 'Preview' : 'Current'}</span>
        </div>
        <div
          className={'appearance-material appearance-swatch appearance-finish--' + preview.finish}
          data-palette={preview.palette}
          data-finish={preview.finish}
          style={paletteStyle(selectedPalette)}
          aria-hidden="true"
        >
          <div className="appearance-mini-rail">
            <i />
            <i />
            <i />
            <i />
          </div>
          <div className="appearance-mini-workspace">
            <i />
            <i />
            <i />
          </div>
        </div>
        <div>
          <div className="appearance-preview-name">{selectedPalette.label}</div>
          <p className="appearance-hint">The palette colors the whole dashboard in Light or Dark.</p>
        </div>
        <div className="appearance-field">
          <label htmlFor="appearance-texture">Texture</label>
          <FormSelect
            id="appearance-texture"
            label="Texture"
            value={preview.finish}
            options={FINISHES}
            onChange={(finish) => {
              lastControl.current = 'texture'
              setPreview((current) => ({ ...current, finish }))
              setNotice('')
            }}
          />
        </div>
      </div>
      <div className="dashboard-pane appearance-finishes">
        <h2 className="dashboard-pane-title">Palette Library</h2>
        <p className="appearance-lede">
          Choose a gradient to preview its signature texture, then mix it with any finish.
        </p>
        <fieldset ref={choices} className="appearance-group">
          <legend className="sr-only">Palette</legend>
          <div className="appearance-grid">
            {PALETTES.map((palette) => {
              const selected = preview.palette === palette.value
              return (
                <label key={palette.value} className="appearance-card">
                  <input
                    type="radio"
                    name="appearance-palette"
                    aria-label={
                      palette.value === 'aira' ? palette.label : palette.label + ', ' + finishOf(palette.finish).label
                    }
                    value={palette.value}
                    checked={selected}
                    onChange={() => {
                      lastControl.current = 'palette'
                      setPreview({ palette: palette.value, finish: palette.finish })
                      setNotice('')
                    }}
                  />
                  <span
                    className="appearance-material appearance-art"
                    data-palette={palette.value}
                    data-finish={palette.finish}
                    style={paletteStyle(palette)}
                    aria-hidden="true"
                  >
                    {selected && (
                      <span className="appearance-check">
                        <Check size={15} strokeWidth={2.5} />
                      </span>
                    )}
                  </span>
                  <span className="appearance-stops" data-palette={palette.value} aria-hidden="true">
                    {palette.stops.map((stop, index) => (
                      <span key={index} style={{ backgroundColor: stop }} />
                    ))}
                  </span>
                  <span className="appearance-name">{palette.label}</span>
                  <span className="appearance-hint">
                    {palette.value === 'aira' ? 'Original canvas' : finishOf(palette.finish).label}
                  </span>
                </label>
              )
            })}
          </div>
        </fieldset>
      </div>
      <div className="dashboard-pane appearance-display">
        <h2 className="dashboard-pane-title">Display</h2>
        <DisplayOption setting="glow" label="Cursor glow" on="on" off="off" defaultOn={true} />
        <DisplayOption setting="surfaces" label="Solid reading surfaces" on="solid" off="glass" defaultOn={false} />
      </div>
      {dirty && (
        <div
          className="appearance-actions dashboard-pane"
          ref={actions}
          onFocusCapture={() => {
            pendingFocus.current = true
          }}
          onBlurCapture={(event) => {
            if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) {
              pendingFocus.current = false
            }
          }}
        >
          <div className="appearance-pending">
            <span>Unsaved preview</span>
            <span className="appearance-hint">
              {selectedPalette.label} · {finishOf(preview.finish).label}
            </span>
            {notice && (
              <p className="appearance-notice" role="alert">
                {notice}
              </p>
            )}
          </div>
          <Button
            type="button"
            onClick={() => {
              focusChoice(saved)
              setPreview(saved)
              setNotice('')
            }}
          >
            Cancel
          </Button>
          <Button variant="primary" type="button" onClick={apply}>
            Apply
          </Button>
        </div>
      )}
      <p className="sr-only" role="status">
        {dirty
          ? 'Previewing ' +
            selectedPalette.label +
            ' with ' +
            finishOf(preview.finish).label +
            ' — nothing is saved yet.'
          : 'Showing ' + selectedPalette.label + ' with ' + finishOf(saved.finish).label + '.'}
      </p>
    </section>
  )
}

function DisplayOption({
  setting,
  label,
  on,
  off,
  defaultOn
}: {
  setting: string
  label: string
  on: string
  off: string
  defaultOn: boolean
}) {
  const key = 'aira-' + setting
  function read() {
    try {
      return (localStorage.getItem(key) ?? (defaultOn ? on : off)) === on
    } catch {
      return defaultOn
    }
  }
  const [value, setValue] = useState(read)
  useEffect(() => {
    const change = () => setValue(read())
    addEventListener('storage', change)
    return () => removeEventListener('storage', change)
  }, [key])
  return (
    <div className="appearance-option">
      <Toggle
        label={label}
        checked={value}
        onChange={(next) => {
          try {
            localStorage.setItem(key, next ? on : off)
            setValue(next)
            dispatchEvent(new Event('aira:display'))
          } catch {
            toast('Device preferences could not be saved.', false)
          }
        }}
      />
    </div>
  )
}
