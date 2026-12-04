import dns from 'dns';
import { buildApp } from './app';
import { config } from './config';
import { startNotificationScans } from './services/notification.service';

// 本机无 IPv6 出口，而部分外部域名（如华为 AGC 存储）为双栈：
// Node fetch 默认按 DNS 原始顺序连接，命中 AAAA 会直接失败（fetch failed）。
// 强制 IPv4 优先，与 curl 的 Happy Eyeballs 行为对齐。
dns.setDefaultResultOrder('ipv4first');

async function start() {
  try {
    const app = await buildApp();
    await app.listen({ port: config.port, host: '0.0.0.0' });
    // 通知系统：AI 生成任务定时兜底扫描（每分钟，覆盖客户端不再轮询的场景）
    startNotificationScans();
    console.log(`Server running on http://0.0.0.0:${config.port}`);
  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
}

start();
