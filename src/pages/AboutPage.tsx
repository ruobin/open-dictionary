import { Link } from 'react-router-dom'
import BuyMeCoffeeButton from '../components/BuyMeCoffeeButton'
import { useDocumentMeta } from '../hooks/useDocumentMeta'
import { usePaymentsConfig } from '../hooks/usePaymentsConfig'
import { useI18n } from '../i18n/I18nContext'

export default function AboutPage() {
  const { t } = useI18n()
  const { config: paymentsConfig } = usePaymentsConfig()
  useDocumentMeta({
    title: t('about.docTitle'),
    description: t('about.docDescription'),
    canonical: `${window.location.origin}/about`,
  })

  return (
    <div className="about-page">
      <h1 className="page-title">{t('about.title')}</h1>

      <section className="about-section">
        <h2>{t('about.howTitle')}</h2>
        <p>{t('about.howP1')}</p>
        <p>{t('about.howP2')}</p>
      </section>

      <section className="about-section">
        <h2>{t('about.adsTitle')}</h2>
        <p>{t('about.adsP1')}</p>
      </section>

      {paymentsConfig?.enabled && (
        <section className="about-section">
          <h2>{t('about.supportTitle')}</h2>
          <p>{t('about.supportP1', { limit: paymentsConfig.memberDailyLimit })}</p>
          <p>
            <BuyMeCoffeeButton variant="inline" />
          </p>
        </section>
      )}

      <section className="about-section">
        <h2>{t('about.wrongTitle')}</h2>
        <p>
          {t('about.wrongP1a')}<strong>{t('about.wrongReportCta')}</strong>{t('about.wrongP1b')}
        </p>
      </section>

      <section className="about-section">
        <h2>{t('about.browseTitle')}</h2>
        <p>
          <Link to="/browse/a">{t('about.browseLink')}</Link>.
        </p>
      </section>
    </div>
  )
}
