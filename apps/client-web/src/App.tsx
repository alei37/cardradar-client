import { Logo } from './components/Logo';
import { useTheme } from './hooks';
import { WorkbenchPage } from './pages/WorkbenchPage';

const MAIN_SITE = 'https://cardradar.cc';

/**
 * 客户端外壳：只有 Logo、明暗切换和去线上查价的外链。
 * 主站首页、卡带库、详情页都不随这个仓库分发。
 */
export function App() {
  const [theme, toggleTheme] = useTheme();
  return (
    <div className="client-shell">
      <header className="client-topbar">
        <Logo />
        <nav className="client-topbar-actions" aria-label="客户端导航">
          <a className="button button-ghost" href={MAIN_SITE + '/catalog'} target="_blank" rel="noreferrer noopener">
            去线上查价
          </a>
          <button
            type="button"
            className="button button-ghost"
            onClick={toggleTheme}
            aria-label={theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
          >
            {theme === 'dark' ? '浅色' : '深色'}
          </button>
        </nav>
      </header>
      <main className="client-main">
        <WorkbenchPage />
      </main>
    </div>
  );
}
