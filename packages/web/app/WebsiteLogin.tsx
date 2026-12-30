import { WebsiteWordmark } from "./WebsiteWordmark.js";
import React from "react";
import { SiteLandscape } from "./SiteLandscape.js";
import { useFieldFeedback } from "./useFieldFeedback.js";
import { WorkbenchIcon } from "./workbench-icons.js";
import { useAccountSession } from "./AccountSessionProvider.js";
import { ThemeToggle } from "./ThemeToggle.js";
import { isPublicWebsiteOrigin, websiteAuthUrl } from "./website-routes.js";

export function WebsiteLogin({
  registration = false,
  desktopLogin = false,
  remoteAccess = false,
  websiteAuth,
  destination = "/app",
}: {
  registration?: boolean;
  desktopLogin?: boolean;
  remoteAccess?: boolean;
  websiteAuth?: "login" | "signup";
  destination?: string;
}) {
  const account = useAccountSession();
  const officialWebsite = isPublicWebsiteOrigin(new URL(window.location.href));
  const [register, setRegister] = React.useState(registration || websiteAuth === "signup");
  const [username, setUsername] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [inviteCode, setInviteCode] = React.useState("");
  const inviteNeeded = register && account.invitationRequired;
  const validInvite = /^CS-[A-Za-z0-9_-]{22}$/.test(inviteCode.trim());
  const [showPassword, setShowPassword] = React.useState(false);
  const { input, feedback, clear, report } = useFieldFeedback<"invite" | "username" | "password">();
  React.useEffect(() => {
    if (
      register &&
      account.ready &&
      !account.registrationAllowed &&
      !account.loginCapabilitiesLoading &&
      !account.loginCapabilitiesError
    ) {
      setRegister(false);
      clear();
      setShowPassword(false);
    }
  }, [
    register,
    account.ready,
    account.registrationAllowed,
    account.loginCapabilitiesLoading,
    account.loginCapabilitiesError,
    clear,
  ]);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    clear();
    if (inviteNeeded && !validInvite) {
      report("invite", "请输入管理员发给你的完整邀请码。");
      return;
    }
    if (!/^[a-z0-9][a-z0-9._-]{2,63}$/i.test(username.trim())) {
      report("username", "用户名须为 3–64 位，以英文字母或数字开头，可含 . _ -。");
      return;
    }
    if (password.length < 12 || password.length > 1024) {
      report("password", "密码须为 12–1024 个字符。");
      return;
    }
    if (
      await account.signIn(register ? "register" : "login", {
        username: username.trim().toLowerCase(),
        password,
        ...(inviteNeeded ? { inviteCode: inviteCode.trim() } : {}),
      })
    ) {
      setPassword("");
      setInviteCode("");
      setShowPassword(false);
    }
  };
  return (
    <main className={websiteAuth ? "website-login site-sign-in" : "website-login"}>
      {websiteAuth && <SiteLandscape />}
      <header className="website-brand">
        {officialWebsite ? (
          <a href="/" aria-label="CodeShell 官网">
            <WebsiteWordmark />
          </a>
        ) : (
          <WebsiteWordmark />
        )}
        {officialWebsite ? (
          <a className="website-home-link" href="/">
            返回官网
          </a>
        ) : null}
        <ThemeToggle className={officialWebsite ? undefined : "website-header-theme"} />
      </header>
      <div className="website-welcome">
        <section className="auth-card website-auth" aria-labelledby="website-login-title">
          <p className="website-eyebrow">{register ? "从这里开始" : "欢迎回来"}</p>
          <h1 id="website-login-title">
            {register
              ? "创建你的账号"
              : remoteAccess
                ? "登录以确认远程访问"
                : desktopLogin
                  ? "登录 CodeShell 电脑端"
                  : "继续你的工作"}
          </h1>
          <p className="website-muted">
            {remoteAccess
              ? "登录后继续确认本次远程访问。请核对目标电脑，再使用 Passkey 验证。"
              : desktopLogin
                ? register
                  ? "创建账号后继续确认电脑登录，无需返回重新填写。"
                  : "先登录网页账号，再确认要登录的电脑。此页面会保留你的电脑登录请求。"
                : registration
                  ? "创建账号后，返回 CodeShell 客户端登录。"
                  : register
                    ? "首次发消息时，连接自己的模型。"
                    : "登录后可在云端聊天，或连接自己的电脑。"}
          </p>
          {(registration || websiteAuth === "signup") &&
          account.ready &&
          !account.loginCapabilitiesLoading &&
          !account.loginCapabilitiesError &&
          !account.registrationAllowed ? (
            <p role="status" className="website-hint">
              当前服务未开放注册，可使用已有账号登录。
            </p>
          ) : null}
          {account.loginCapabilitiesLoading ? <p role="status">正在读取登录方式…</p> : null}
          {account.loginCapabilitiesError ? (
            <div>
              <p role="alert" className="form-error">
                {account.loginCapabilitiesError}
              </p>
              <button
                className="website-button"
                disabled={account.loginCapabilitiesLoading}
                onClick={() => void account.refreshLoginCapabilities()}
              >
                重试读取登录方式
              </button>
            </div>
          ) : null}
          <form onSubmit={(event) => void submit(event)}>
            {inviteNeeded ? (
              <label>
                邀请码
                <input
                  aria-label="邀请码"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  maxLength={25}
                  required
                  value={inviteCode}
                  onChange={(event) => setInviteCode(event.target.value)}
                  disabled={account.busy}
                  {...input("invite", "account-invite-help")}
                />
                {feedback(
                  "invite",
                  <small id="account-invite-help">向管理员领取，每个邀请码限用一次。</small>,
                )}
              </label>
            ) : null}
            <label>
              用户名
              <input
                maxLength={64}
                aria-label="用户名"
                {...input("username", register ? "website-username-help" : undefined)}
                autoCapitalize="none"
                spellCheck={false}
                autoComplete="username"
                value={username}
                disabled={account.busy}
                onChange={(event) => setUsername(event.target.value)}
                required
              />
              {feedback(
                "username",
                register && (
                  <small id="website-username-help">3–64 位，英文或数字开头，可含 . _ -</small>
                ),
              )}
            </label>
            <div className="website-password">
              <label htmlFor="website-password">密码</label>
              <input
                id="website-password"
                type={showPassword ? "text" : "password"}
                aria-label="密码"
                {...input("password", register ? "website-password-help" : undefined)}
                maxLength={1024}
                autoComplete={register ? "new-password" : "current-password"}
                value={password}
                disabled={account.busy}
                onChange={(event) => setPassword(event.target.value)}
                required
              />
              <button
                type="button"
                className="ghost website-password-toggle"
                aria-pressed={showPassword}
                aria-label="显示密码"
                onClick={() => setShowPassword(!showPassword)}
              >
                {showPassword ? "隐藏密码" : "显示密码"}
              </button>
              {feedback(
                "password",
                register && (
                  <small id="website-password-help">至少 12 个字符，可以用一句话。</small>
                ),
              )}
            </div>
            {account.error && (
              <p role="alert" className="form-error">
                {account.error}
              </p>
            )}
            <button
              className="send website-wide"
              disabled={
                account.busy ||
                !account.ready ||
                (register && (account.loginCapabilitiesLoading || !account.registrationAllowed))
              }
              type="submit"
            >
              {account.busy ? "正在连接…" : register ? "创建账号" : "登录"}
            </button>
          </form>
          {account.githubEnabled ? (
            <div className="website-provider-login">
              <div className="website-divider">其他登录方式</div>
              <button
                className="website-button website-wide"
                disabled={
                  account.busy || account.loginCapabilitiesLoading || !account.githubEnabled
                }
                onClick={() => {
                  if (inviteNeeded && !validInvite) {
                    report("invite", "请输入管理员发给你的完整邀请码。");
                    return;
                  }
                  clear();
                  void account.github("login", inviteNeeded ? inviteCode.trim() : undefined);
                }}
              >
                使用 GitHub 继续
              </button>
              <p className="website-hint">
                {account.invitationRequired
                  ? "已绑定的 GitHub 账号可直接登录，首次注册需要邀请码。"
                  : "首次登录会按服务设置创建账号，工具访问另行授权。"}
              </p>
            </div>
          ) : null}
          {account.registrationAllowed && websiteAuth ? (
            <a
              className="website-button website-wide"
              href={websiteAuthUrl(register ? "login" : "signup", destination)}
            >
              {register ? "已有账号？登录" : "没有账号？创建账号"}
            </a>
          ) : account.registrationAllowed ? (
            <button
              className="ghost website-wide"
              disabled={account.busy || account.loginCapabilitiesLoading}
              onClick={() => {
                setRegister(!register);
                setShowPassword(false);
                clear();
                account.clearError();
              }}
            >
              {register ? "已有账号？登录" : "没有账号？创建账号"}
            </button>
          ) : null}
          {account.oauthPending ? (
            <button className="ghost website-wide" onClick={account.cancelGithub}>
              取消 GitHub 授权
            </button>
          ) : null}
          {account.status ? (
            <p role="status" className="website-hint">
              {account.status}
            </p>
          ) : null}
          {!account.ready && !account.busy ? (
            <button className="website-button" onClick={() => void account.restore()}>
              重试连接
            </button>
          ) : null}
        </section>
        {!websiteAuth && (
          <aside className="website-introduction" aria-label="账号使用指南">
            <h2>选择工作区</h2>
            <dl className="website-access-guide">
              <div>
                <dt>
                  <WorkbenchIcon name="cloud" />
                  {officialWebsite ? "云端工作区" : "云端项目"}
                </dt>
                <dd>
                  {officialWebsite
                    ? "在输入框旁连接个人模型，开始对话或运行云端任务。"
                    : "在项目中管理文件、模型和对话。"}
                </dd>
              </div>
              <div>
                <dt>
                  <WorkbenchIcon name="computer" />
                  桌面控制
                </dt>
                <dd>在桌面端登录同一账号并开启远程访问，选择在线电脑后用 Passkey 连接。</dd>
              </div>
              <div>
                <dt>
                  <WorkbenchIcon name="phone" />
                  手机连接
                </dt>
                <dd>在同一 Wi-Fi 下扫码配对，外出时用浏览器打开已登记的电脑。</dd>
              </div>
            </dl>
          </aside>
        )}
      </div>
    </main>
  );
}

/** This page finishes only a website session. Native clients log in separately. */
export function WebsiteRegistration() {
  const account = useAccountSession();
  if (!account.session?.authenticated) return <WebsiteLogin registration />;
  return (
    <main className="website-login website-desktop-login">
      <header className="website-brand">
        <a href="/" aria-label="CodeShell 官网">
          <WebsiteWordmark />
        </a>
      </header>
      <section className="auth-card website-auth">
        <h1>账号已就绪</h1>
        <p>{account.session.account?.displayName}</p>
        <p>请返回 CodeShell 客户端，使用此账号登录。</p>
        <a className="website-button" href="/app">
          继续使用网页版
        </a>
        <button className="ghost" disabled={account.busy} onClick={() => void account.logout()}>
          退出当前网页账号
        </button>
        {account.error ? <p role="alert">{account.error}</p> : null}
      </section>
    </main>
  );
}
