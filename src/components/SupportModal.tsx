import { useAuth0 } from '@auth0/auth0-react'
import { useEffect, useState, type FormEvent } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { createPayPalOrder, formatUsdCents, PaymentApiError } from '../api/payments'
import { useAccessToken } from '../hooks/useAccessToken'
import { usePaymentsConfig, useSupportModalState } from '../hooks/usePaymentsConfig'
import { useUsage } from '../hooks/useUsage'
import { useI18n } from '../i18n/I18nContext'
import { CoffeeIcon } from './BuyMeCoffeeButton'

const PRESET_CENTS = [200, 500, 1000] // $2, $5, $10
const MIN_CENTS = 100
const MAX_CENTS = 50_000

export default function SupportModal() {
  const { open, openModal, closeModal } = useSupportModalState()
  const { config } = usePaymentsConfig()
  const { usage } = useUsage()
  const { getToken, isAuthenticated } = useAccessToken()
  const { loginWithRedirect } = useAuth0()
  const { t } = useI18n()
  const location = useLocation()
  const navigate = useNavigate()

  const [selectedCents, setSelectedCents] = useState<number>(500)
  const [customInput, setCustomInput] = useState<string>('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Re-open the modal automatically after Auth0 login if user clicked "Sign in first".
  useEffect(() => {
    const params = new URLSearchParams(location.search)
    if (params.get('support') === '1' && config?.enabled) {
      openModal()
      params.delete('support')
      const nextSearch = params.toString()
      navigate(`${location.pathname}${nextSearch ? `?${nextSearch}` : ''}`, { replace: true })
    }
  }, [location.pathname, location.search, config?.enabled, openModal, navigate])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) closeModal()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open, submitting, closeModal])

  if (!open || !config?.enabled) return null

  const activeCents = (() => {
    if (customInput.trim() === '') return selectedCents
    const parsed = Number(customInput)
    if (!Number.isFinite(parsed)) return NaN
    return Math.round(parsed * 100)
  })()

  const validAmount = Number.isInteger(activeCents) && activeCents >= MIN_CENTS && activeCents <= MAX_CENTS
  const alreadyMember = usage?.tier === 'member' || usage?.tier === 'owner' || usage?.tier === 'exempt'
  const priorPaidCents = usage?.totalPaidCents ?? 0
  const thresholdCents = config.memberThresholdCents
  const memberLimit = config.memberDailyLimit
  const unlocksMember = validAmount && priorPaidCents + activeCents > thresholdCents

  function signInToLink(): void {
    const params = new URLSearchParams(location.search)
    params.set('support', '1')
    const returnTo = `${location.pathname}?${params.toString()}`
    void loginWithRedirect({ appState: { returnTo } })
  }

  async function handleSubmit(e: FormEvent): Promise<void> {
    e.preventDefault()
    if (!validAmount || submitting) return
    setSubmitting(true)
    setError(null)
    try {
      const order = await createPayPalOrder(activeCents, isAuthenticated ? getToken : undefined)
      window.location.assign(order.approveUrl)
    } catch (err) {
      setSubmitting(false)
      if (err instanceof PaymentApiError) setError(err.message)
      else setError(t('support.errorGeneric'))
    }
  }

  const amountLabel = validAmount ? formatUsdCents(activeCents) : '…'

  return (
    <div
      className="support-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) closeModal()
      }}
    >
      <div className="support-modal" role="dialog" aria-modal="true" aria-labelledby="support-modal-title">
        <div className="support-modal-header">
          <h2 id="support-modal-title" className="support-modal-title">
            <CoffeeIcon size={18} />
            <span>{t('support.modalTitle')}</span>
          </h2>
          <button
            type="button"
            className="icon-btn"
            aria-label={t('support.close')}
            onClick={() => !submitting && closeModal()}
          >
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <p className="support-modal-body">{t('support.modalBody')}</p>

        <form onSubmit={(e) => void handleSubmit(e)}>
          <div className="support-presets" role="group" aria-label={t('support.chooseAmount')}>
            {PRESET_CENTS.map((cents) => {
              const active = customInput.trim() === '' && selectedCents === cents
              return (
                <button
                  key={cents}
                  type="button"
                  className={`support-preset ${active ? 'is-active' : ''}`}
                  onClick={() => {
                    setSelectedCents(cents)
                    setCustomInput('')
                    setError(null)
                  }}
                >
                  ${cents / 100}
                </button>
              )
            })}
            <label className={`support-custom ${customInput.trim() !== '' ? 'is-active' : ''}`}>
              <span className="sr-only">{t('support.customAmount')}</span>
              <span className="support-custom-prefix">$</span>
              <input
                type="number"
                inputMode="decimal"
                min="1.00"
                max="500.00"
                step="0.01"
                placeholder={t('support.customPlaceholder')}
                value={customInput}
                onChange={(e) => {
                  setCustomInput(e.target.value)
                  setError(null)
                }}
              />
            </label>
          </div>

          <div className={`support-perk ${alreadyMember || unlocksMember ? 'is-highlight' : ''}`}>
            {alreadyMember ? (
              <p>{t('support.perkAlreadyMember', { limit: memberLimit })}</p>
            ) : isAuthenticated ? (
              unlocksMember ? (
                <p>{t('support.perkUnlock', { limit: memberLimit })}</p>
              ) : (
                <p>{t('support.perkThresholdHint', { limit: memberLimit })}</p>
              )
            ) : (
              <>
                <p>{t('support.perkSignInHint', { limit: memberLimit })}</p>
                <button type="button" className="btn btn-ghost support-signin-btn" onClick={signInToLink}>
                  {t('support.signInFirst')}
                </button>
              </>
            )}
          </div>

          {!validAmount && customInput.trim() !== '' && (
            <p className="support-error" role="alert">
              {t('support.invalidAmount')}
            </p>
          )}
          {error && (
            <p className="support-error" role="alert">
              {error}
            </p>
          )}

          <div className="support-modal-actions">
            <button
              type="submit"
              className="btn btn-primary support-pay-btn"
              disabled={!validAmount || submitting}
            >
              {submitting
                ? t('support.redirecting')
                : config.provider === 'mock'
                  ? t('support.payMock', { amount: amountLabel })
                  : t('support.payWithPayPal', { amount: amountLabel })}
            </button>
          </div>

          {config.env === 'sandbox' && (
            <p className="support-env-note">{t('support.sandboxNote')}</p>
          )}
          {config.env === 'mock' && (
            <p className="support-env-note">{t('support.mockNote')}</p>
          )}
        </form>
      </div>
    </div>
  )
}
