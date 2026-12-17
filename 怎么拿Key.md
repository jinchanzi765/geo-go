# 怎么拿 Key

GEO Go 要用你自己的 AI 接口 Key 去问 AI。至少接一个平台就能开始用。
按次计费，金额很小；第一次用建议每个平台先充 10~20 元。

> 各家控制台的菜单名称偶尔会改版，找不到的话，直接在控制台顶部搜「API Key」。

## 千问（阿里云百炼）

1. 打开 https://bailian.console.aliyun.com ，用阿里云账号登录（没有就注册，需要实名）。
2. 找到「API-KEY」管理页面，点「创建 API-KEY」，复制下来。
3. 回到 GEO Go 第 1 步，粘贴到「千问」那一栏，点「保存并测试」。

测试报 `Arrearage`（欠费）：说明账户余额不够，去阿里云充值。

## 豆包（火山方舟）

1. 打开 https://console.volcengine.com/ark ，用火山引擎账号登录（需要实名）。
2. 在「API Key 管理」里创建一个 Key，复制下来。
3. 在「开通管理」里开通豆包模型。
4. **开通联网搜索**：在方舟控制台找到「联网内容插件」（或者叫联网搜索），点开通。不开通的话，AI 只会凭记忆回答，看不到它引用了哪些网站。
5. 回到 GEO Go 第 1 步，粘贴到「豆包」那一栏，点「保存并测试」。

测试报 `ToolNotOpen`：说明第 4 步的联网插件还没开通。
测试报模型不存在：说明第 3 步那个模型没开通，或者模型名改了。去「开通管理」里看一下现在的模型名，填进 GEO Go 的「模型」那一栏。

## DeepSeek（官方 API）

1. 登录 [DeepSeek 开放平台](https://platform.deepseek.com/api_keys)，创建并复制 API Key。
2. 在 GEO Go 第 1 步的「DeepSeek」里粘贴官方 Key，点「保存并测试」。模型固定为 `deepseek-flash`。旧版用户也要重新填写，不能共用豆包的火山方舟 Key。
3. 看到「已连通」就说明接口可用。DeepSeek 会自行判断是否[联网搜索](https://api-docs.deepseek.com/zh-cn/guides/web_tools/)，有时本次未搜索，有时搜了但没有引用。诊断只统计实际引用的网页。

如果报 401，请检查是否填了 DeepSeek 官方 Key。402 表示余额不足，429 表示触发限流，可稍后再试。

## 元宝（腾讯混元）

混元已经迁到腾讯云 TokenHub，新开通都走这里。

1. 打开 https://console.cloud.tencent.com/tokenhub/apikey ，用腾讯云账号登录（需要实名）。
2. 页面上方地域选「广州」，点「创建 API Key」，填个名字，可访问范围选全选，确定后复制 Key。
3. 打开 https://console.cloud.tencent.com/tokenhub/open-management?regionId=1&tab=tools （开通管理 → 插件），把「联网搜索」打开。不开的话元宝只能凭记忆答，没有信源。
4. 回到 GEO Go 第 1 步，粘贴到「元宝」那一栏，点「保存并测试」。

模型默认用 hy3，也可以填 hy4。以前在旧混元控制台建过 Key 的也能直接用，模型栏填 hunyuan-turbos-latest。

说明：元宝 App 里还用了 DeepSeek 和微信公众号搜索，混元接口搜到的和 App 不完全一样。

## 文心（百度千帆）

1. 打开 https://console.bce.baidu.com/qianfan ，用百度智能云账号登录（需要实名）。
2. 在「API Key」页面创建一个 Key（以 bce-v3 开头），复制下来。
3. 回到 GEO Go 第 1 步，粘贴到「文心」那一栏，点「保存并测试」。

测试报模型不存在：去千帆「模型列表」里找一个支持联网搜索的文心模型，把名字填进「模型」那一栏。

## 测试通过是什么样

卡片上显示「已连通」，就可以去第 2 步建项目了。
