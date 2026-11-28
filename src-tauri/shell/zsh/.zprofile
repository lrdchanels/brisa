# Brisa: loads your .zprofile
ZDOTDIR=$BRISA_USER_ZDOTDIR
[[ -f $ZDOTDIR/.zprofile ]] && source $ZDOTDIR/.zprofile
ZDOTDIR=$__brisa_zdotdir
