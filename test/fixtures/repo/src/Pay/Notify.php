<?php

namespace App\Pay;

class Notify
{
    public function handle(array $notify): void
    {
        if ($notify['trade_state'] === 'SUCCESS') {
            Order::find($notify['out_trade_no'])->markPaid();
        }
    }
}

// end
