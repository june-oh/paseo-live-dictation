Live Dictation 使用 Cohere Transcribe 2 在所连接的电脑上识别语音。在电脑端说话时，文字会直接出现在 Paseo 输入框中。

## iPhone 和 Android

1. 在 Live Dictation 设置中下载 Nano 或 2B，开启语音服务器。
2. 在 Paseo 语音设置中选择 OpenAI 作为听写服务。基础 URL 为 `http://127.0.0.1:8791/v1`。如果改过端口，请使用设置中显示的地址。
3. API 密钥填 `local`，模型填 `nano` 或 `2b`。

在手机上点按 Paseo 自带的麦克风按钮，停止录音后即可看到文字。插件按钮使用电脑麦克风，因此不会出现在手机上。OpenAI 指的是 API 格式。使用上述地址时无需 OpenAI 账号或付费密钥。

## 电脑端

点击输入框旁的波形按钮开始听写，点击停止后会补上最后几个字。远程连接时使用远端电脑的麦克风。界面语言跟随 Paseo，听写语言可以单独设置。

## 其他插件

在电脑端，也可以在 Progress、Generative UI、Side Chat、Bots、Doc Viewer、Design Canvas、Annotations 和 Workboard 的输入框中听写。在设置的“其他插件”中开启需要的插件。点击输入框后，角落会出现一个小按钮。Mira 有自己的按钮，始终可用。

## 录音格式和存储

内置引擎可直接读取常规 PCM WAV。转换 M4A、AAC、MP3、WebM、Ogg、3GP、AMR、FLAC 等录音需要在所连接的电脑上安装 FFmpeg。实际支持的编码取决于 FFmpeg 版本。上传文件和转换后的 WAV 各限 50 MB。

服务器仅允许本机访问，不校验密钥内容，请勿对外开放。处理结束后会删除临时文件。开启保存选项后，插件会保留识别结果和最近 200 条录音。

在 Windows 上，可与另行安装的应用共享 ONNX 模型。插件会以当前用户身份执行缓存文件 `bridge.path` 或环境变量 `LIVE_DICTATION_BRIDGE` 指定的 Node 脚本。仅使用可信的脚本。未配置时插件独立运行。
