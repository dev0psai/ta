Output demo-raw.gif
Set Shell bash
Set FontSize 15
Set Width 1000
Set Height 520
Set Padding 16
Set Theme "Catppuccin Mocha"

Hide
Type "export PATH=/home/tim/demo/bin:$PATH TA_AGENT_DIR=/home/tim/demo/agent TA_PLUGINS= TA_HINDSIGHT=0 TA_SKIP_VERSION_CHECK=1 TA_UPDATE_CHECK=0"
Enter
Type "cd /home/tim/demo/proj && clear"
Enter
Show
Sleep 400ms
Type "ta -m litellm/qwen4-35b-a3b 'fix the bug in math.js and run node test.js'"
Enter
Sleep 14s
