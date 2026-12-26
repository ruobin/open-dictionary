import { openSupportModal, usePaymentsConfig } from '../hooks/usePaymentsConfig'
import { useUsage } from '../hooks/useUsage'
import { useI18n } from '../i18n/I18nContext'

export function CoffeeIcon({ size = 15 }: { size?: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M17 8h1a4 4 0 0 1 0 8h-1" />
      <path d="M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4Z" />
      <line x1="6" y1="2" x2="6" y2="4" />
      <line x1="10" y1="2" x2="10" y2="4" />
      <line x1="14" y1="2" x2="14" y2="4" />
    </svg>
  )
}

export default function BuyMeCoffeeButton({ variant = 'header' }: { variant?: 'header' | 'inline' }) {
  const { config } = usePaymentsConfig()
  const { usage } = useUsage()
  const { t } = useI18n()

  // Stay completely hidden until PayPal is configured (or dev mock is enabled).
  if (!config?.enabled) return null

  const isMember = usage?.tier === 'member'
  const label =
    variant === 'header' && isMember
      ? t('support.memberBadge')
      : variant === 'header'
        ? t('support.headerCta')
        : t('support.cta')

  const className =
    variant === 'header'
      ? `coffee-btn ${isMember ? 'coffee-btn-member' : ''}`
      : 'btn btn-primary coffee-btn-inline'

  return (
    <button
      type="button"
      className={className}
      onClick={openSupportModal}
      title={t('support.cta')}
    >
      <CoffeeIcon size={variant === 'header' ? 14 : 16} />
      <span>{label}</span>
    </button>
  )
}
