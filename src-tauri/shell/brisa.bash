# Brisa: bash start-up file. Loads the same as a login shell and adds the folder report (OSC 7)
# so Brisa knows where you are. Your files are not touched.
[ -f /etc/profile ] && . /etc/profile
__brisa_p=
for __brisa_f in ~/.bash_profile ~/.bash_login ~/.profile; do
  if [ -f "$__brisa_f" ]; then __brisa_p=$__brisa_f; break; fi
done
[ -n "$__brisa_p" ] && . "$__brisa_p"
# ~/.bashrc is loaded here unless the login file already loaded it
if [ -f ~/.bashrc ] && ! { [ -n "$__brisa_p" ] && grep -qs 'bashrc' "$__brisa_p"; }; then . ~/.bashrc; fi
unset __brisa_p __brisa_f
# the path goes as is (not encoded): Brisa reads it up to the end of the sequence, spaces and accents included
__brisa_osc7() { printf '\033]7;file://%s%s\007' "${HOSTNAME:-localhost}" "$PWD"; }
PROMPT_COMMAND="__brisa_osc7${PROMPT_COMMAND:+;$PROMPT_COMMAND}"
