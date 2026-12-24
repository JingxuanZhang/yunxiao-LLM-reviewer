<?php
// explicitly re-included by negated ignore rule
if ($notify['trade_state'] === 'SUCCESS') {
    Order::markPaid($notify['out_trade_no']);
}
