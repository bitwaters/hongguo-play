# 通用 HTTPS 反向代理

适用于已有证书的域名。入口只需要 HTTPS 域名，主机不必拥有独立公网 IP。以下示例使用站点根路径。若需要 Cloudflare 访客识别和原 IPv4 入口共存，请改用[专用模式](cloudflare.md)。

在仓库根目录的 `.env` 填入实际地址，再运行 `./hongguo up local`。

```dotenv
SITE_URL=https://watch.example.com
PORT=3100
```

非标准端口需要写在 SITE_URL 里，例如 `https://watch.example.com:8443`。输入浏览器实际访问的地址，不附带路径。不要同时启用 PUBLIC_IP、CLOUDFLARE_HOST 或受邀网关。只开放反代端口，应用继续监听回环。此站点没有口令，需要私用时在代理层设置访问控制。

### Nginx、宝塔、1Panel

1. 在面板创建站点、绑定域名并部署有效证书。将 HTTP 转到 HTTPS。
2. 反代目标设为 `http://127.0.0.1:3100`。面板已生成 location 时，只调整其中的指令，不要重复定义。使用 OpenResty 的面板可使用相同指令。

```nginx
location / {
    proxy_pass http://127.0.0.1:3100;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header Range $http_range;
    proxy_set_header If-Range $http_if_range;
    proxy_cache off;
    proxy_buffering off;
    proxy_read_timeout 120s;
}
```

3. 确保访问者无法自行指定真实 IP 和转发协议。保留浏览器 Origin 与 Set-Cookie。执行配置检查再重载，例如 `nginx -t`。先打开站点，再点一集，检查创建会话返回 200、视频分段返回 206。

### Caddy

```caddy
watch.example.com {
    reverse_proxy 127.0.0.1:3100 {
        header_up Host {http.request.hostport}
        header_up X-Real-IP {remote_host}
        header_up X-Forwarded-Proto https
    }
}
```

Nginx Proxy Manager 可填写相同目标，开启 SSL 和 Force SSL，禁用缓存，核对生成的 location 覆盖真实 IP 和协议头。

### 代理也在容器里

容器里的 127.0.0.1 指向代理自身。可将代理接入应用所在的专用 Docker 网络，转发到 `http://app:3100`，只将代理容器的稳定地址加入 `TRUSTED_PROXIES`。例如 `TRUSTED_PROXIES=172.25.0.5`，多个地址或 CIDR 以逗号分隔。显式设置会替代默认列表。不要将网络中的不可信容器加入可信范围。

默认信任环回地址和 Linux 容器的默认 IPv4 网桥网关。应用要求来源可信、外部 Host 和协议匹配、单个有效 X-Real-IP，写入还须匹配浏览器 Origin。若发生 403，先核对这四项。不要通过关闭来源校验解决。`./hongguo doctor` 从容器内部访问域名，不能回流访问公网域名的网络还需用外网浏览器验证。
