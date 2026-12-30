import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './styles/mobile.css';

const container = document.getElementById('root');

if (!container) {
  throw new Error('移动端缺少 #root 容器');
}

createRoot(container).render(<App />);
