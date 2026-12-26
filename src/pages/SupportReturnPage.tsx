import { useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { capturePayPalOrder, formatUsdCents, PaymentApiError, type CaptureCheckoutResponse } from '../api/payments'
import { notifyUsageChanged } from '../api/usage'
import { useAccessToken } from '../hooks/useAccessToken'
import { useDocumentMeta } from '../hooks/useDocumentMeta'
import { openSupportModal } from '../hooks/usePaymentsConfig'
import { useI18n } from '../i18n/I18nContext'

export default function SupportReturnPage({ cancelled = false }: { cancelled?: boolean }) {
  const { t } = useI18n()
  const [params] = useSearchParams()
  const { getToken, authReady, isAuthenticated } = useAccessToken()
  const orderId = params.get('token')?.trim() ?? ''

  const [state, setState] = useState<
    | { kind: 'loading' }
    | { kind: 'done'; result: CaptureCheckoutResponse }
    | { kind: 'error'; message: string }
  >({ kind: 'loading' })

  const startedFor = useRef<string | null>(null)

  useDocumentMeta({
    title: cancelled ? t('support.cancelDocTitle') : t('support.returnDocTitle'),
    description: t('support.modalBody'),
  })

  useEffect(() => {
    if (cancelled) return
    if (!authReady) return
    if (!orderId) {
      setState({ kind: 'error', message: t('support.returnMissingOrder') })
      return
    }
    if (startedFor.current === orderId) return
    startedFor.current = orderId

    capturePayPalOrder(orderId, isAuthenticated ? getToken : undefined)
      .then((result) => {
        setState({ kind: 'done', result })
        notifyUsageChanged()
      })
      .catch((err) => {
        const message = err instanceof PaymentApiError ? err.message : t('support.returnError')
        setState({ kind: 'error', message })
      })
  }, [cancelled, authReady, orderId, isAuthenticated, getToken, t])

  if (cancelled) {
    return (
      <div className="state-msg support-return">
        <h1>{t('support.cancelTitle')}</h1>
        <p>{t('support.cancelBody')}</p>
        <div className="quota-panel-actions">
          <button type="button" className="btn btn-primary" onClick={openSupportModal}>
            {t('support.tryAgain')}
          </button>
          <Link className="btn btn-ghost" to="/">
            {t('notFound.home')}
          </Link>
        </div>
      </div>
    )
  }

  if (state.kind === 'loading') {
    return (
      <div className="state-msg support-return" role="status">
        <h1>{t('support.capturingTitle')}</h1>
        <p>{t('support.capturingBody')}</p>
      </div>
    )
  }

  if (state.kind === 'error') {
    return (
      <div className="state-msg support-return" role="alert">
        <h1>{t('support.returnErrorTitle')}</h1>
        <p>{state.message}</p>
        <div className="quota-panel-actions">
          <button type="button" className="btn btn-primary" onClick={openSupportModal}>
            {t('support.tryAgain')}
          </button>
          <Link className="btn btn-ghost" to="/">
            {t('notFound.home')}
          </Link>
        </div>
      </div>
    )
  }

  const { result } = state
  const amount = formatUsdCents(result.amountCents)

  return (
    <div className="state-msg support-return">
      <h1>{t('support.thanksTitle')}</h1>
      <p>{t('support.thanksPaid', { amount })}</p>
      {result.isMember ? (
        <p className="support-return-member">
          {t('support.thanksMemberUnlocked', { limit: result.memberDailyLimit })}
        </p>
      ) : result.linkedToAccount ? (
        <p className="quota-panel-free">
          {t('support.thanksBelowThreshold', { limit: result.memberDailyLimit })}
        </p>
      ) : (
        <p className="quota-panel-free">{t('support.thanksAnon')}</p>
      )}
      <div className="quota-panel-actions">
        <Link className="btn btn-primary" to="/">
          {t('notFound.home')}
        </Link>
      </div>
    </div>
  )
}
