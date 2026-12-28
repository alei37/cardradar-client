import { BookOpen, ExternalLink, Moon, Sun } from 'lucide-react';
import { Logo } from './components/Logo';
import { useTheme } from './hooks';
import { WorkbenchPage } from './pages/WorkbenchPage';

const MAIN_SITE = 'https://cardradar.cc';

/**
 * 客户端外壳：本机运行徽标、去线上查价/领券指南的外链，以及带图标的明暗切换。
 * 主站首页、卡带库、详情页都不随这个仓库分发。
 */
export function App() {
  const [theme, toggleTheme] = useTheme();
  const dark = theme === 'dark';
  const themeLabel = dark ? '浅色' : '深色';
  return (
    <div className="client-shell">
      <header className="client-topbar">
        <div className="client-topbar-inner">
          <div className="client-topbar-brand">
            <Logo />
            <span className="client-local-badge" title="价格与收藏数据只保存在这台电脑上">
              <span className="client-local-dot" aria-hidden="true" />
              开源桌面端 · 本机运行
            </span>
          </div>
          <nav className="client-topbar-actions" aria-label="客户端导航">
            <a className="client-nav-link" href={MAIN_SITE + '/catalog'} target="_blank" rel="noreferrer noopener">
              <ExternalLink size={16} strokeWidth={2.4} aria-hidden="true" />
              <span>线上查价</span>
            </a>
            <a className="client-nav-link" href={MAIN_SITE + '/coupon-guide'} target="_blank" rel="noreferrer noopener">
              <BookOpen size={16} strokeWidth={2.4} aria-hidden="true" />
              <span>领券指南</span>
            </a>
            <button
              type="button"
              className="client-theme-toggle"
              onClick={toggleTheme}
              aria-label={'切换到' + themeLabel + '主题'}
              title={'切换到' + themeLabel + '主题'}
            >
              {dark ? (
                <Sun size={16} strokeWidth={2.4} aria-hidden="true" />
              ) : (
                <Moon size={16} strokeWidth={2.4} aria-hidden="true" />
              )}
              <span>{themeLabel}</span>
            </button>
          </nav>
        </div>
      </header>
      <main className="client-main">
        <WorkbenchPage />
      </main>
    </div>
  );
}
