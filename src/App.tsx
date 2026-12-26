import { lazy, Suspense } from 'react'
import { Route, Routes, useLocation } from 'react-router-dom'
import Header from './components/Header'
import Sidebar from './components/Sidebar'
import ExtensionBanner from './components/ExtensionBanner'
import SupportModal from './components/SupportModal'
import { useUserData } from './hooks/useUserData'
import { useFavorites } from './hooks/useFavorites'
import Home from './pages/Home'
import WordPage from './pages/WordPage'
import HistoryPage from './pages/HistoryPage'
import AboutPage from './pages/AboutPage'
import PrivacyPage from './pages/PrivacyPage'
import BrowsePage from './pages/BrowsePage'
import SupportReturnPage from './pages/SupportReturnPage'
import NotFoundPage from './pages/NotFoundPage'

const AdminApp = lazy(() => import('./pages/admin'))

function DictionaryApp() {
  const userData = useUserData()
  const favorites = useFavorites()

  return (
    <div className="app-shell">
      <ExtensionBanner />
      <Header />
      <main className="app-main">
        <div className="content">
          <Routes>
            <Route path="/" element={<Home />} />
            <Route
              path="/word/:term"
              element={<WordPage userData={userData} favorites={favorites} />}
            />
            <Route path="/history" element={<HistoryPage history={userData.history} />} />
            <Route path="/about" element={<AboutPage />} />
            <Route path="/privacy" element={<PrivacyPage />} />
            <Route path="/browse/:letter" element={<BrowsePage />} />
            <Route path="/browse/:letter/:page" element={<BrowsePage />} />
            <Route path="/support/return" element={<SupportReturnPage />} />
            <Route path="/support/cancel" element={<SupportReturnPage cancelled />} />
            <Route path="*" element={<NotFoundPage />} />
          </Routes>
        </div>
        <Sidebar history={userData.history} favorites={favorites.favorites} />
      </main>
      <SupportModal />
    </div>
  )
}

export default function App() {
  const location = useLocation()
  const isAdmin = location.pathname === '/admin' || location.pathname.startsWith('/admin/')

  if (isAdmin) {
    return (
      <Suspense fallback={<div className="state-msg">Loading admin…</div>}>
        <AdminApp />
      </Suspense>
    )
  }

  return <DictionaryApp />
}

